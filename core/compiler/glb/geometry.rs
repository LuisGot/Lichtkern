use super::{Buffer, Contents, Goal, tangent};
use crate::compiler::mesh::Mesh;
use anyhow::Result;
use glam::Vec3;
use serde_json::{Value as Json, json};
use std::collections::HashMap;

impl Contents<'_> {
    pub(super) fn geometry(
        &self,
        buffer: &mut Buffer,
        meters: f32,
        stage: bool,
        goal: Option<Goal>,
    ) -> Result<Vec<Json>> {
        let parts = &self.nodes;
        let models = &self.models;
        let mut geometry = Vec::with_capacity(models.len());
        let mut uv_needed: Vec<_> = models.iter().map(|m| m.authored_uv).collect();
        let mut normals_mapped = vec![false; models.len()];
        for item in parts {
            let part = item.part;
            if let Some(id) = item.mesh
                && (part.map > 0 || part.normal_map > 0 || part.orm_map > 0)
            {
                uv_needed[id] = true;
                normals_mapped[id] |= part.normal_map > 0;
            }
        }
        for ((mesh, want_uv), mapped) in models.iter().zip(uv_needed).zip(normals_mapped) {
            // Without NORMAL, glTF derives flat normals from winding. This lets
            // adjoining faces share editable corners even at a hard edge.
            let flat = mesh.targets.is_empty()
                && !want_uv
                && mesh.indices.as_chunks::<3>().0.iter().all(|face| {
                    let [a, b, c] = face.map(|i| mesh.vertices[i as usize]);
                    a.n == b.n
                        && b.n == c.n
                        && (b.p - a.p).cross(c.p - a.p).normalize_or_zero().dot(a.n) > 0.999999
                });
            let mut points = vec![];
            let mut normals = vec![];
            let mut uv = vec![];
            let mut basis = mapped.then(|| tangent::Basis::new(mesh)).transpose()?;
            let indices: Vec<_> = if let Some(b) = &mut basis {
                for &corner in &b.corners {
                    let v = mesh.vertices[mesh.indices[corner] as usize];
                    points.push(v.p * meters);
                    normals.push(v.n);
                    uv.push(v.uv);
                }
                std::mem::take(&mut b.indices)
            } else if mesh.targets.is_empty() && !(stage && mesh.dynamic) {
                // Weld in first-use order using exactly the attributes being exported.
                // Canonicalize signed zero only for comparisons, not for emitted data.
                let key = |v: &crate::compiler::mesh::Vertex| {
                    let tex = if want_uv { v.uv } else { glam::Vec2::ZERO };
                    let n = if flat { Vec3::ZERO } else { v.n };
                    [v.p.x, v.p.y, v.p.z, n.x, n.y, n.z, tex.x, tex.y]
                        .map(|x| if x == 0. { 0 } else { x.to_bits() })
                };

                let remap = goal.map(|_| {
                    let keys: Vec<_> = mesh.vertices.iter().map(key).collect();
                    let (count, ids) = meshopt::generate_vertex_remap(&keys, Some(&mesh.indices));
                    points.reserve(count);
                    if !flat {
                        normals.reserve(count);
                    }
                    if want_uv {
                        uv.reserve(count);
                    }
                    ids
                });

                let mut unique = HashMap::new();
                mesh.indices
                    .iter()
                    .map(|&id| {
                        let v = &mesh.vertices[id as usize];
                        let next = points.len() as u32;
                        let index = match &remap {
                            Some(ids) => ids[id as usize],
                            None => *unique.entry(key(v)).or_insert(next),
                        };
                        if index == next {
                            points.push(v.p * meters);
                            if !flat {
                                normals.push(v.n);
                            }
                            if want_uv {
                                uv.push(v.uv);
                            }
                        }
                        index
                    })
                    .collect()
            } else {
                for v in &mesh.vertices {
                    points.push(v.p * meters);
                    normals.push(v.n);
                    if want_uv {
                        uv.push(v.uv);
                    }
                }
                mesh.indices.clone()
            };
            let first_view = buffer.views.len();
            let shared = (goal == Some(Goal::Realtime) && !flat)
                .then(|| buffer.interleave(&points, &normals, &uv, basis.as_ref()));
            let positions = buffer.attribute(&points, "VEC3", shared, 0);
            let (low, high) = points.iter().fold(
                (Vec3::splat(f32::INFINITY), Vec3::splat(f32::NEG_INFINITY)),
                |(lo, hi), &p| (lo.min(p), hi.max(p)),
            );
            buffer.accessors[positions]["min"] = json!(low);
            buffer.accessors[positions]["max"] = json!(high);
            let index_view = buffer.views.len();
            let indices = buffer.indices(&indices, points.len(), goal);
            let mut primitive = json!({"attributes":{"POSITION":positions},"indices":indices});
            if !flat {
                primitive["attributes"]["NORMAL"] =
                    json!(buffer.attribute(&normals, "VEC3", shared, 12));
            }
            if want_uv {
                primitive["attributes"]["TEXCOORD_0"] =
                    json!(buffer.attribute(&uv, "VEC2", shared, 24));
            }
            if let Some(b) = &basis {
                primitive["attributes"]["TANGENT"] =
                    json!(buffer.attribute(&b.tangents, "VEC4", shared, 32));
            }
            if !mesh.targets.is_empty() {
                primitive["targets"] = targets(buffer, mesh, meters, points.len(), basis.as_ref())?;
            }
            for (i, view) in buffer.views.iter_mut().enumerate().skip(first_view) {
                view["target"] = json!(if i == index_view { 34963 } else { 34962 });
            }
            geometry.push(primitive);
        }

        Ok(geometry)
    }
}

fn targets(
    buffer: &mut Buffer,
    mesh: &Mesh,
    meters: f32,
    count: usize,
    basis: Option<&tangent::Basis>,
) -> Result<Json> {
    let mut keys = vec![];
    for target in &mesh.targets {
        let mut low = Vec3::splat(f32::INFINITY);
        let mut high = -low;
        let mut position = Vec::new();
        let mut normal = Vec::new();
        for i in 0..count {
            let source = basis
                .as_ref()
                .map_or(i, |b| mesh.indices[b.corners[i]] as usize);
            let a = &mesh.vertices[source];
            let b = &target.0[source];
            let delta = (b.p - a.p) * meters;
            low = low.min(delta);
            high = high.max(delta);
            position.push(delta);
            normal.push(b.n - a.n);
        }
        let index = buffer.vec3(&position);
        buffer.accessors[index]["min"] = json!(low);
        buffer.accessors[index]["max"] = json!(high);
        let mut pose = json!({"POSITION":index,"NORMAL":buffer.vec3(&normal)});
        if let Some(b) = basis {
            let next = tangent::directions(&target.0, &mesh.indices)?;
            let delta: Vec<_> = b
                .corners
                .iter()
                .zip(&b.tangents)
                .map(|(&i, t)| (next[i] - *t).truncate())
                .collect();
            pose["TANGENT"] = json!(buffer.vec3(&delta));
        }
        keys.push(pose);
    }

    Ok(Json::Array(keys))
}
