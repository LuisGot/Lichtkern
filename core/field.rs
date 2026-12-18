//! Indexed marching cubes for sampled functions, brushes and particle density.
use crate::surface::Surface;
use crate::{Floats, Indices, Numbers, Result, export, invalid};
use glam::DVec3;
use std::sync::LazyLock;

// Walk the six oriented faces in order. In a checkerboard both adjacent
// cubes isolate the same inside corners. Disjoint loops stay disjoint.
fn polygons(mask: usize) -> Vec<Vec<usize>> {
    let mut next = [None; 24];
    let mut starts = Vec::new();
    for face in [
        [0, 2, 3, 1],
        [4, 5, 7, 6],
        [0, 1, 5, 4],
        [2, 6, 7, 3],
        [0, 4, 6, 2],
        [1, 3, 7, 5],
    ] {
        let mut start = None;
        for i in 0..7 {
            let (a, b) = (face[i % 4], face[(i + 1) % 4]);
            if ((mask >> a) ^ (mask >> b)) & 1 == 0 {
                continue;
            }
            let edge = 3 * a.min(b) + ((a ^ b) >> 1);
            if mask & (1 << b) != 0 {
                start = (i < 4).then_some(edge);
            } else if let Some(first) = start {
                next[first] = Some(edge);
                starts.push(first);
            }
        }
    }
    let mut loops = Vec::new();
    for first in starts {
        if next[first].is_none() {
            continue;
        }
        let mut edge = first;
        let mut ring = Vec::new();
        while let Some(to) = next[edge].take() {
            ring.push(edge);
            edge = to;
        }
        loops.push(ring);
    }
    loops
}

static CASES: LazyLock<[Vec<Vec<usize>>; 256]> = LazyLock::new(|| std::array::from_fn(polygons));

pub fn count(size: [usize; 3]) -> Result<usize> {
    let n = size.iter().fold(1usize, |n, &s| n.saturating_mul(s));
    if size.iter().any(|&s| s < 2) || n > 16_777_216 {
        return Err(invalid(
            "Use increasing bounds and at most 16 million field samples",
        ));
    }
    Ok(n)
}

pub struct Grid<'a> {
    pub min: DVec3,
    pub step: DVec3,
    pub size: [usize; 3],
    pub values: &'a [f32],
}

impl Grid<'_> {
    fn slope(&self, i: usize, k: usize, x: usize, stride: usize) -> f64 {
        let a = usize::from(x > 0);
        let b = usize::from(x + 1 < self.size[k]);
        (self.values[i + b * stride] as f64 - self.values[i - a * stride] as f64)
            / (self.step[k] * (a + b) as f64)
    }

    fn edge(
        &self,
        i: usize,
        axis: usize,
        corner: [usize; 3],
        strides: [usize; 3],
        level: f64,
    ) -> (DVec3, DVec3) {
        let j = i + strides[axis];
        let dv = self.values[j] as f64 - self.values[i] as f64;
        let t = ((level - self.values[i] as f64) / dv).clamp(0.0001, 0.9999);
        let mut p = DVec3::ZERO;
        let mut n = DVec3::ZERO;
        for k in 0..3 {
            let d = usize::from(k == axis);
            n[k] = self.slope(i, k, corner[k], strides[k]) * (1. - t)
                + self.slope(j, k, corner[k] + d, strides[k]) * t;
            p[k] = self.min[k] + (corner[k] as f64 + d as f64 * t) * self.step[k];
        }
        let len = n.length();
        if len > 0. {
            n /= len
        } else {
            n[axis] = dv.signum()
        }
        (p, n)
    }

    pub fn contour(&self, level: f64) -> Result<Surface> {
        let [nx, ny, nz] = self.size;
        let plane = nx * ny;
        let strides = [1, nx, plane];
        let offsets = [
            0,
            1,
            nx,
            nx + 1,
            plane,
            plane + 1,
            plane + nx,
            plane + nx + 1,
        ];
        let v = self.values;
        let column = |i: usize| {
            (usize::from((v[i] as f64) < level) << 1)
                | (usize::from((v[i + nx] as f64) < level) << 3)
                | (usize::from((v[i + plane] as f64) < level) << 5)
                | (usize::from((v[i + plane + nx] as f64) < level) << 7)
        };
        // At most two slices of vertices are live. Scan occupied intervals
        // per row so distant drops do not require visiting empty cells.
        let mut cache = vec![[u32::MAX; 3]; plane * 2];
        let mut rows = vec![(0, 0); ny * 2];
        let scan = |z: usize, rows: &mut [(usize, usize)]| {
            for (row, values) in rows.iter_mut().zip(v[z * plane..].chunks_exact(nx)) {
                let inside = |&x: &f32| (x as f64) < level;
                *row = match values.iter().position(inside) {
                    None => (nx, 0),
                    Some(first) => (first, values.iter().rposition(inside).unwrap() + 1),
                };
            }
        };
        scan(0, &mut rows[..ny]);
        let mut surface = Surface::default();
        for z in 0..nz - 1 {
            let next = 1 - (z & 1);
            scan(z + 1, &mut rows[next * ny..(next + 1) * ny]);
            cache[next * plane..(next + 1) * plane].fill([u32::MAX; 3]);
            for y in 0..ny - 1 {
                let span = [rows[y], rows[y + 1], rows[y + ny], rows[y + ny + 1]];
                let start = span.iter().map(|s| s.0).min().unwrap().saturating_sub(1);
                let end = span.iter().map(|s| s.1).max().unwrap().min(nx - 1);
                if start >= end {
                    continue;
                }
                let row = nx * (y + ny * z);
                let mut left = column(row + start);
                for x in start..end {
                    let at = row + x;
                    let right = column(at + 1);
                    let mask = (left >> 1) | right;
                    left = right;
                    if mask == 0 || mask == 255 {
                        continue;
                    }
                    for ring in &CASES[mask] {
                        let mut ids = [0; 12];
                        for (&e, id) in ring.iter().zip(&mut ids) {
                            let (a, axis) = (e / 3, e % 3);
                            let i = at + offsets[a];
                            let slot = &mut cache[i % (2 * plane)][axis];
                            if *slot == u32::MAX {
                                let corner = [x + (a & 1), y + ((a >> 1) & 1), z + (a >> 2)];
                                let (p, n) = self.edge(i, axis, corner, strides, level);
                                *slot = surface.vertex(p, n);
                            }
                            *id = *slot;
                        }
                        surface.face(&ids[..ring.len()]);
                    }
                }
            }
        }
        if surface.indices.is_empty() {
            return Err(invalid(
                "No surface found. Check the bounds, field or spacing",
            ));
        }
        Ok(surface)
    }
}

#[export]
pub fn contour(min: Numbers, step: Numbers, size: Indices, values: Floats) -> Result<Surface> {
    let size = [size[0] as usize, size[1] as usize, size[2] as usize];
    if count(size)? != values.len() {
        return Err(invalid("Wrong field dimensions"));
    }
    Grid {
        min: DVec3::from_slice(&min),
        step: DVec3::from_slice(&step),
        size,
        values: &values,
    }
    .contour(0.)
}

#[test]
fn every_cube_configuration_closes_against_its_neighbors() {
    use std::collections::HashSet;
    // Surround all eight samples with an outside layer. Every directed
    // triangle edge must occur once, and have exactly one reverse edge.
    for mask in 1..256 {
        let mut values = [1.; 64];
        for i in 0..8 {
            if mask & (1 << i) != 0 {
                values[21 + (i & 1) + 4 * ((i >> 1) & 1) + 16 * (i >> 2)] = -1.;
            }
        }
        let mesh = Grid {
            min: DVec3::ZERO,
            step: DVec3::ONE,
            size: [4; 3],
            values: &values,
        }
        .contour(0.)
        .unwrap();
        assert!(mesh.volume() > 0., "inverted case {mask}");
        let mut edges = HashSet::new();
        for &[a, b, c] in mesh.indices.as_chunks::<3>().0 {
            for (p, q) in [(a, b), (b, c), (c, a)] {
                assert!(
                    p != q && edges.insert((p, q)),
                    "duplicate edge in case {mask}"
                );
            }
        }
        assert!(
            edges.iter().all(|&(i, j)| edges.contains(&(j, i))),
            "open case {mask}"
        );
    }
}
