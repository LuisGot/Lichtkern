//! Tessellate a parametric patch into the caller's existing mesh buffers.
use crate::{Indices, Numbers, length};
use glam::{DVec3, Vec2, Vec3};

struct Border {
    first: usize,
    step: usize,
    count: usize,
    adjacent: usize,
    segments: usize,
    sign: f64,
}

// A whole boundary can collapse to one pole. Its normal is the area
// sum of the adjacent fan, including only edges inside the patch.
fn pole(points: &[DVec3], edge: Border) -> Option<DVec3> {
    let Border {
        first,
        step,
        count,
        adjacent,
        segments,
        sign,
    } = edge;
    let origin = points[first];
    let tol = length(points[adjacent] - origin) * 1e-8;
    if (1..count).any(|i| length(points[first + i * step] - origin) > tol) {
        return None;
    }
    let mut normal = DVec3::ZERO;
    for i in 0..segments {
        let a = points[adjacent + i * step] - origin;
        let b = points[adjacent + (i + 1) % count * step] - origin;
        normal += a.cross(b);
    }
    Some(normal * sign)
}

#[cfg_attr(target_arch = "wasm32", crate::export)]
pub fn patch(
    samples: Numbers,
    dimensions: Indices,
    points: &mut [f32],
    normals: &mut [f32],
    uv: &mut [f32],
    indices: &mut [u32],
) -> u32 {
    tessellate(
        bytemuck::cast_slice(&samples),
        std::array::from_fn(|i| dimensions[i] as usize),
        indices,
        |i, p, n, t| {
            points[3 * i..3 * i + 3].copy_from_slice(&p.to_array());
            normals[3 * i..3 * i + 3].copy_from_slice(&n.to_array());
            uv[2 * i..2 * i + 2].copy_from_slice(&t.to_array());
        },
    )
}

// Keep the same diagonals, seam normals and UVs for authored and tracked surfaces.
pub(crate) fn tessellate(
    source: &[DVec3],
    [u, v, width, height, base]: [usize; 5],
    indices: &mut [u32],
    mut vertex: impl FnMut(usize, Vec3, Vec3, Vec2),
) -> u32 {
    let row = u + 1;
    let mut poles = [None; 4];
    if v != height {
        for (i, y) in [0, v].into_iter().enumerate() {
            poles[i] = pole(
                source,
                Border {
                    first: y * width,
                    step: 1,
                    count: width,
                    adjacent: y.abs_diff(1) * width,
                    segments: u,
                    sign: if i == 0 { -1. } else { 1. },
                },
            );
        }
    }
    if u != width {
        for (i, x) in [0, u].into_iter().enumerate() {
            poles[2 + i] = pole(
                source,
                Border {
                    first: x,
                    step: width,
                    count: height,
                    adjacent: x.abs_diff(1),
                    segments: v,
                    sign: if i == 0 { 1. } else { -1. },
                },
            );
        }
    }
    let at = |x: usize, y: usize| {
        if y == 0 && poles[0].is_some() {
            0
        } else if y == v && poles[1].is_some() {
            v * width
        } else if x == 0 && poles[2].is_some() {
            0
        } else if x == u && poles[3].is_some() {
            u
        } else {
            y * width + x
        }
    };
    let neighbors = |p: usize, n: usize, steps: usize| {
        if n == steps {
            let i = if p == n { 0 } else { p };
            [
                if i == 0 { n - 1 } else { i - 1 },
                i,
                if i + 1 == n { 0 } else { i + 1 },
            ]
        } else {
            [p.saturating_sub(1), p, (p + 1).min(steps)]
        }
    };
    let mut used = 0;
    for y in 0..=v {
        let [y0, cy, y1] = neighbors(y, height, v);
        for x in 0..=u {
            let [x0, cx, x1] = neighbors(x, width, u);
            let p = at(cx, cy);
            let b = at(x0, cy);
            let d = at(cx, y0);
            let i = y * row + x;
            let pole = if y == 0 {
                poles[0]
            } else if y == v {
                poles[1]
            } else {
                None
            }
            .or(if x == 0 {
                poles[2]
            } else if x == u {
                poles[3]
            } else {
                None
            });
            let n = pole.unwrap_or_else(|| {
                (source[at(x1, cy)] - source[b]).cross(source[at(cx, y1)] - source[d])
            });
            let uv = Vec2::new(
                (x as f64 / u as f64) as f32,
                (1. - y as f64 / v as f64) as f32,
            );
            vertex(i, source[p].as_vec3(), n.as_vec3(), uv);
            if x == 0 || y == 0 {
                continue;
            }
            let prev = at(x0, y0);
            let id = (i + base) as u32;
            let top = id - row as u32;
            if prev != d && d != p {
                indices[used..used + 3].copy_from_slice(&[top - 1, top, id]);
                used += 3;
            }
            if prev != b && b != p {
                indices[used..used + 3].copy_from_slice(&[top - 1, id, id - 1]);
                used += 3;
            }
        }
    }
    used as u32
}
