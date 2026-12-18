use crate::compiler::{
    glb::Goal,
    mesh::{Mesh, Vertex},
};
use anyhow::Result;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Fidelity {
    Exact,
    Perceptual,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    pub goal: Goal,
    pub fidelity: Fidelity,
    pub max_deviation: Option<f64>, // meters, after all parent scales
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub triangles_before: usize,
    pub triangles: usize,
    pub simplified: usize,
    pub estimated_meshes: usize,
    pub bound_meters: Option<f64>,
}

// A regular patch can be coarsened without guessing a distance from an error metric.
// The old triangulation refines the new one. On each small triangle the difference
// is affine, so the maximum distance occurs at one of its three vertices.
fn patch(mesh: &Mesh, meters: f32, limit: f64) -> Option<(Vec<u32>, f64)> {
    let v = &mesh.vertices;
    // Authored surfaces and revolved solids have opposite diagonals. A
    // revolved pole omits one triangle per cell where an edge has zero length.
    let (row, flipped) = match mesh.indices.as_slice() {
        [0, 1, n, 0, ..] => (n.checked_sub(1)? as usize, false),
        [0, 1, n, ..] => (*n as usize, true),
        [n, 1, _, ..] => (*n as usize, true),
        _ => return None,
    };
    if row < 3 || !v.len().is_multiple_of(row) {
        return None;
    }
    let (w, h) = (row - 1, v.len() / row - 1);
    if h < 2 {
        return None;
    }
    let mut source = mesh.indices.as_chunks::<3>().0.iter();
    for y in 0..h {
        for x in 0..w {
            let a = y * row + x;
            let [a, b, c, d] = [a, a + 1, a + row + 1, a + row];
            let faces = if flipped {
                [[a, b, d], [d, b, c]]
            } else {
                [[a, b, c], [a, c, d]]
            };
            for (j, face) in faces.into_iter().enumerate() {
                if flipped
                    && ((j == 0 && y == 0 && v[a].p == v[b].p)
                        || (j == 1 && y + 1 == h && v[c].p == v[d].p))
                {
                    continue;
                }
                if *source.next()? != face.map(|id| id as u32) {
                    return None;
                }
            }
        }
    }
    if source.next().is_some() {
        return None;
    }
    let position = |i: usize| (v[i].p * meters).as_dvec3();
    let vertex = |x: usize, y: usize| (if flipped { h - y } else { y }) * row + x;
    let mut best = None;
    let mut step = 2;
    'levels: while w.is_multiple_of(step) && h.is_multiple_of(step) {
        let mut error = 0.0_f64;
        let mut indices = Vec::with_capacity(mesh.indices.len() / step / step);
        for y in (0..h).step_by(step) {
            for x in (0..w).step_by(step) {
                let a = vertex(x, y);
                let b = a + step;
                let d = vertex(x, y + step);
                let c = d + step;
                let p = position(a);
                let normal = |i, j| (position(i) - p).cross(position(j) - p);
                let pole = [
                    flipped && y == 0 && v[a].p == v[b].p,
                    flipped && y + step == h && v[c].p == v[d].p,
                ];
                if pole == [true, true] {
                    break 'levels;
                }
                let mut faces = [normal(b, c), normal(c, d)];
                // Compare winding against the surviving triangle at a pole.
                if pole[0] {
                    faces[0] = faces[1];
                }
                if pole[1] {
                    faces[1] = faces[0];
                }
                for j in 0..=step {
                    for i in 0..=step {
                        let k = vertex(x + i, y + j);
                        let (mid, side) = if i >= j { (b, 0) } else { (d, 1) };
                        let f = i.max(j) as f64 / step as f64;
                        let g = i.min(j) as f64 / step as f64;
                        let q = p * (1. - f) + position(mid) * (f - g) + position(c) * g;
                        error = error.max(q.distance(position(k)));
                        let weights = [(1. - f) as f32, (f - g) as f32, g as f32];
                        let [l, m, r] = weights;
                        let n = v[a].n * l + v[mid].n * m + v[c].n * r;
                        let uv = v[a].uv * l + v[mid].uv * m + v[c].uv * r;
                        if error > limit
                            || n.distance_squared(v[k].n) > 0.0001
                            || uv.distance_squared(v[k].uv) > 1e-12
                        {
                            break 'levels;
                        }
                        if i == step || j == step {
                            continue;
                        }
                        let u = position(k + 1) - position(k);
                        let next = vertex(x + i, y + j + 1);
                        let t = position(next + 1) - position(k);
                        let s = position(next) - position(k);
                        if (!(pole[0] && j == 0 && v[k].p == v[k + 1].p)
                            && u.cross(t).dot(faces[side]) <= 0.)
                            || (!(pole[1] && j + 1 == step && v[next].p == v[next + 1].p)
                                && t.cross(s).dot(faces[if i == j { 1 } else { side }]) <= 0.)
                        {
                            break 'levels;
                        }
                    }
                }
                for (i, mut face) in [[a, b, c], [a, c, d]].into_iter().enumerate() {
                    if pole[i] {
                        continue;
                    }
                    if flipped {
                        face.swap(1, 2);
                    }
                    indices.extend(face.map(|id| id as u32));
                }
            }
        }
        best = Some((indices, error));
        step *= 2;
    }
    best
}

fn simplify(mesh: &Mesh, tolerance: f32) -> Result<Option<Vec<u32>>> {
    let bytes = bytemuck::cast_slice(&mesh.vertices);
    let vertices = meshopt::VertexDataAdapter::new(bytes, size_of::<Vertex>(), 0)?;
    let uv = if mesh.authored_uv { 0.025 } else { 0. };
    let reduced = meshopt::simplify_with_attributes_and_locks(
        &mesh.indices,
        &vertices,
        bytemuck::cast_slice(&bytes[std::mem::offset_of!(Vertex, n)..]),
        &[0.05, 0.05, 0.05, uv, uv],
        size_of::<Vertex>(),
        &vec![false; mesh.vertices.len()],
        (mesh.indices.len() / 3 * 12 / 100).max(8) * 3,
        tolerance,
        meshopt::SimplifyOptions::PreserveFolds | meshopt::SimplifyOptions::LockBorder,
        None,
    );
    Ok((reduced.len() >= 24 && reduced.len() < mesh.indices.len()).then_some(reduced))
}

impl Policy {
    fn mesh(
        &self,
        mesh: &mut Mesh,
        meters: f32,
        scale: f64,
        report: &mut Report,
    ) -> Result<Option<Vec<u32>>> {
        if self.goal == Goal::Export
            || mesh.dynamic
            || !mesh.targets.is_empty()
            || mesh.indices.len() < 60
        {
            return Ok(None);
        }
        let mut original = None;
        if self.fidelity == Fidelity::Perceptual
            && scale.is_finite()
            && scale > 0.
            && self.max_deviation != Some(0.)
        {
            let span = mesh.max - mesh.min;
            let longest = span.max_element().max(f32::MIN_POSITIVE);
            let tolerance = 0.0014 * (span.min_element() / longest).max(0.04).sqrt();
            let limit = self.max_deviation.unwrap_or(f64::INFINITY) / scale;
            if let Some((indices, error)) = patch(
                mesh,
                meters,
                limit.min((longest * tolerance * meters) as f64),
            ) {
                original = Some(std::mem::replace(&mut mesh.indices, indices));
                report.bound_meters = report.bound_meters.map(|m| m.max(error * scale));
            } else if self.max_deviation.is_none()
                && let Some(indices) = simplify(mesh, tolerance)?
            {
                original = Some(std::mem::replace(&mut mesh.indices, indices));
                report.estimated_meshes += 1;
                report.bound_meters = None;
            }
        }
        if original.is_some() {
            report.simplified += 1;
            if self.goal == Goal::Realtime {
                meshopt::optimize_vertex_cache_in_place(&mut mesh.indices, mesh.vertices.len());
            }
        }
        // GLB packing visits vertices in first-use order. Keep the source
        // vertex IDs valid until we know which layout is smaller.
        if self.goal == Goal::Size {
            return Ok(original);
        }
        if original.is_some() || self.goal == Goal::Realtime {
            // Preserve primitive order in exact mode, even for coplanar faces.
            let count =
                meshopt::optimize_vertex_fetch_in_place(&mut mesh.indices, &mut mesh.vertices);
            mesh.vertices.truncate(count);
        }
        Ok(None)
    }
}

impl crate::compiler::scene::Scene {
    pub fn optimize_geometry(
        &mut self,
        policy: Policy,
        report: &mut Report,
        selected: Option<&[usize]>,
    ) -> Result<Vec<(usize, Vec<u32>)>> {
        let mut originals = Vec::new();
        let meters = self.meters();
        let mut scales = Vec::new();
        if policy.fidelity == Fidelity::Perceptual && !self.settings.flat {
            scales.resize(self.meshes.len(), 0.0_f64);
            // Multiplying the largest axis of every ancestor bounds every orientation,
            // including nonuniform scales and shared meshes at different sizes.
            let mut parents = Vec::with_capacity(self.parts.len());
            for part in &self.parts {
                let scale =
                    part.parent.map_or(1.0_f64, |p| parents[p]) * part.transform.max_scale() as f64;
                parents.push(scale);
                if let Some(id) = part.mesh {
                    // One sensitive use protects all instances.
                    if part.normal_map != 0
                        || part.orm_map != 0
                        || part.map != 0
                        || part.translucent
                        || part.material.transmission > 0.
                    {
                        scales[id] = f64::INFINITY;
                    } else {
                        scales[id] = scales[id].max(scale);
                    }
                }
            }
        }
        for (id, mesh) in self.meshes.iter_mut().enumerate() {
            let poses = selected.map_or(1, |counts| counts[id]);
            if poses == 0 {
                continue;
            }
            report.triangles_before += mesh.indices.len() / 3 * poses;
            if !self.settings.flat
                && let Some(source) =
                    policy.mesh(mesh, meters, scales.get(id).copied().unwrap_or(0.), report)?
            {
                originals.push((id, source));
            }
            report.triangles += mesh.indices.len() / 3 * poses;
        }
        Ok(originals)
    }
}
