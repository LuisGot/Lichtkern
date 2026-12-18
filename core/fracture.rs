//! Voronoi cuts of convex bodies and thin shells. Whole faces are borrowed
//! across cells. Only a bisector crossing a face creates new corners.
use crate::{Indices, Numbers, Result, export, invalid, length, surface::Surface};
use glam::DVec3;
use std::borrow::Cow;

mod shell;

#[derive(Clone, Copy, Default)]
struct Corner {
    p: DVec3,
    n: DVec3,
    back: DVec3,
    uv: [f32; 2],
}

type Face<'a> = Cow<'a, [Corner]>;
type Body<'a> = Vec<Face<'a>>;

fn unit(v: DVec3) -> DVec3 {
    v * (1. / length(v))
}

fn faces(points: &[DVec3], indices: &[u32], normals: &[DVec3]) -> Result<Vec<Vec<Corner>>> {
    if indices.is_empty() && points.len() == 1 {
        let v: [DVec3; 8] = std::array::from_fn(|i| {
            let sign = |mask| if i & mask != 0 { 0.5 } else { -0.5 };
            points[0] * DVec3::new(sign(1), sign(2), sign(4))
        });
        return Ok([
            [0, 4, 6, 2],
            [1, 3, 7, 5],
            [0, 1, 5, 4],
            [2, 6, 7, 3],
            [0, 2, 3, 1],
            [4, 5, 7, 6],
        ]
        .map(|face| {
            let [a, b, c, _] = face.map(|i| v[i]);
            let n = unit((b - a).cross(c - a));
            face.map(|i| Corner {
                p: v[i],
                n,
                ..Default::default()
            })
            .to_vec()
        })
        .into());
    }
    if (!normals.is_empty() && normals.len() != points.len())
        || indices.iter().any(|&i| i as usize >= points.len())
    {
        return Err(invalid(
            "Use triangle indices and normals matching the mesh vertices",
        ));
    }
    let mut faces = Vec::with_capacity(indices.len() / 3);
    for tri in indices.as_chunks::<3>().0 {
        let [a, b, c] = tri.map(|i| points[i as usize]);
        let n = unit((b - a).cross(c - a));
        if !n.is_finite() {
            continue;
        }
        faces.push(
            tri.map(|idx| {
                let i = idx as usize;
                let n = normals.get(i).map_or(n, |&normal| unit(normal));
                Corner {
                    p: points[i],
                    n,
                    ..Default::default()
                }
            })
            .to_vec(),
        );
    }
    Ok(faces)
}

// Keep the half at a. The cut contour forms one planar cap on a convex solid.
fn clip(piece: &mut Body<'_>, a: DVec3, b: DVec3, eps: f64, cap: bool) -> bool {
    let n = unit(b - a);
    let h = n.dot((a + b) * 0.5);
    let distance = |v: &Corner| {
        let d = n.dot(v.p) - h;
        if d.abs() < eps { 0. } else { d }
    };
    let mut ring = Vec::<DVec3>::new();
    let mut mark = |p: DVec3| {
        if cap && !ring.iter().any(|&q| (p - q).length_squared() < eps * eps) {
            ring.push(p);
        }
    };
    let mut cut = false;
    piece.retain_mut(|face| {
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        for v in face.iter() {
            let d = n.dot(v.p) - h;
            lo = lo.min(d);
            hi = hi.max(d);
        }
        if hi <= -eps {
            return true;
        }
        if lo >= eps {
            cut = true;
            return false;
        }
        let mut kept = Vec::with_capacity(face.len() + 1);
        let mut prev = *face.last().unwrap();
        let mut s = distance(&prev);
        for &v in face.iter() {
            let t = distance(&v);
            if s * t < 0. {
                let along = s / (s - t);
                let interp = |u: DVec3, v: DVec3| u + (v - u) * along;
                let p = interp(prev.p, v.p);
                kept.push(Corner {
                    p,
                    n: unit(interp(prev.n, v.n)),
                    back: interp(prev.back, v.back),
                    uv: [0.; 2],
                });
                mark(p);
            }
            if t <= 0. {
                kept.push(v)
            } else {
                cut = true
            }
            if t == 0. {
                mark(v.p)
            }
            (prev, s) = (v, t);
        }
        if kept.len() < 3 {
            return false;
        }
        *face = Cow::Owned(kept);
        true
    });
    if cut && ring.len() >= 3 {
        let center = ring.iter().copied().sum::<DVec3>() * (1. / ring.len() as f64);
        let x = unit(ring[0] - center);
        let y = n.cross(x);
        let angle = |p: DVec3| y.dot(p - center).atan2(x.dot(p - center));
        ring.sort_by(|&p, &q| angle(p).total_cmp(&angle(q)));
        piece.push(Cow::Owned(
            ring.into_iter()
                .map(|p| Corner {
                    p,
                    n,
                    ..Default::default()
                })
                .collect(),
        ));
    }
    cut
}

struct Part {
    mesh: Surface,
    center: DVec3,
    volume: f64,
    site: usize,
}

#[export]
pub struct Fragments {
    parts: std::vec::IntoIter<Part>,
}

#[cfg_attr(target_arch = "wasm32", export)]
pub fn shard(parts: &mut Fragments, metadata: &mut [f64]) -> Option<Surface> {
    let part = parts.parts.next()?;
    metadata[..3].copy_from_slice(&part.center.to_array());
    metadata[3] = part.volume;
    metadata[4] = part.site as f64;
    Some(part.mesh)
}

fn hub(face: &[Corner]) -> Corner {
    if face.len() == 3 {
        return face[2];
    }
    let k = 1. / face.len() as f64;
    let p = face.iter().map(|v| v.p).sum::<DVec3>() * k;
    let n = unit(face.iter().map(|v| v.n).sum());
    let uv = [
        face[0].uv[0],
        face.iter().map(|v| v.uv[1]).sum::<f32>() / face.len() as f32,
    ];
    Corner {
        p,
        n,
        uv,
        ..Default::default()
    }
}

// Accumulate mass in double precision before converting to local f32 positions.
fn fragment(faces: Body<'_>, site: usize, textured: bool) -> Option<Part> {
    let mut volume = 0.;
    let mut center = DVec3::ZERO;
    let mut hubs = Vec::with_capacity(faces.len());
    for face in &faces {
        let origin = hub(face);
        hubs.push(origin);
        let count = if face.len() == 3 { 1 } else { face.len() };
        for i in 0..count {
            let (a, b) = (face[i].p, face[(i + 1) % face.len()].p);
            let v = origin.p.dot(a.cross(b)) / 6.;
            volume += v;
            center += (origin.p + a + b) * (v * 0.25);
        }
    }
    if volume == 0. {
        return None;
    }
    center *= 1. / volume;
    let mut mesh = Surface::default();
    for (face, origin) in faces.iter().zip(hubs) {
        let mut vertex = |v: Corner| {
            if textured {
                mesh.uv.push(v.uv)
            }
            mesh.vertex(v.p - center, v.n)
        };
        let start = vertex(origin);
        let count = if face.len() == 3 { 2 } else { face.len() };
        for &v in &face[..count] {
            vertex(v);
        }
        if count == 2 {
            mesh.indices.extend([start, start + 1, start + 2]);
        } else {
            for j in 0..count as u32 {
                mesh.indices
                    .extend([start, start + 1 + j, start + 1 + (j + 1) % count as u32]);
            }
        }
    }
    Some(Part {
        mesh,
        center,
        volume: volume.abs(),
        site,
    })
}

#[export]
pub fn fracture(
    points: Numbers,
    indices: Indices,
    normals: Numbers,
    sites: Numbers,
    thickness: f64,
    ratio: f64,
) -> Result<Fragments> {
    let mut source = faces(
        bytemuck::cast_slice(&points),
        &indices,
        bytemuck::cast_slice(&normals),
    )?;
    let sites: &[DVec3] = bytemuck::cast_slice(&sites);
    if sites.is_empty() || source.is_empty() {
        return Err(invalid("Provide a solid and one or more fracture sites"));
    }
    if thickness > 0. {
        shell::offset(&mut source, thickness)?;
    }
    let eps = source
        .iter()
        .flatten()
        .map(|v| length(v.p))
        .fold(0., f64::max)
        * 1e-7;
    let mut parts = Vec::new();
    let solid = ratio == 0. && thickness == 0.;
    for (i, &a) in sites.iter().enumerate() {
        let mut order = sites
            .iter()
            .enumerate()
            .filter(|(j, _)| i != *j)
            .map(|(_, &b)| (b, length(b - a)))
            .collect::<Vec<_>>();
        order.sort_by(|p, q| p.1.total_cmp(&q.1));
        let mut piece = source
            .iter()
            .map(|f| Cow::Borrowed(f.as_slice()))
            .collect::<Body<'_>>();
        let mut extent = f64::INFINITY;
        for (b, d) in order {
            if d <= eps {
                return Err(invalid("Use distinct fracture sites"));
            }
            if d > extent {
                break;
            }
            if !clip(&mut piece, a, b, eps, solid) {
                continue;
            }
            if piece.is_empty() {
                break;
            }
            // A plane half way to the next site cannot cut outside this sphere.
            let r2 = piece
                .iter()
                .flat_map(|f| f.iter())
                .map(|v| (v.p - a).length_squared())
                .fold(0., f64::max);
            extent = 2. * (r2.sqrt() + eps);
        }
        if solid {
            parts.extend(fragment(piece, i, false));
        } else {
            for region in shell::close(piece, ratio, eps) {
                parts.extend(fragment(region, i, thickness > 0.));
            }
        }
    }
    Ok(Fragments {
        parts: parts.into_iter(),
    })
}
