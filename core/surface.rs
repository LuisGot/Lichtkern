use crate::{Floats, Indices, export};
use glam::DVec3;
use std::mem::take;

#[export]
pub fn coords(mesh: &mut Surface) -> Floats {
    crate::array(take(&mut mesh.uv).into_flattened())
}

#[derive(Default)]
#[export]
pub struct Surface {
    points: Vec<[f32; 3]>,
    normals: Vec<[f32; 3]>,
    pub(crate) indices: Vec<u32>,
    pub(crate) uv: Vec<[f32; 2]>,
}

#[export]
pub fn points(mesh: &mut Surface) -> Floats {
    crate::array(take(&mut mesh.points).into_flattened())
}

#[export]
pub fn normals(mesh: &mut Surface) -> Floats {
    crate::array(take(&mut mesh.normals).into_flattened())
}

#[export]
pub fn triangles(mesh: &mut Surface) -> Indices {
    crate::array(take(&mut mesh.indices))
}

impl Surface {
    pub fn vertex(&mut self, p: DVec3, n: DVec3) -> u32 {
        let id = self.points.len() as u32;
        self.points.push(p.as_vec3().to_array());
        self.normals.push(n.as_vec3().to_array());
        id
    }

    fn point(&self, i: u32) -> DVec3 {
        self.points[i as usize].map(f64::from).into()
    }

    pub fn volume(&self) -> f64 {
        self.indices
            .as_chunks::<3>()
            .0
            .iter()
            .map(|f| {
                let [a, b, c] = f.map(|i| self.point(i));
                a.dot(b.cross(c))
            })
            .sum::<f64>()
            / 6.
    }

    pub(crate) fn face(&mut self, ids: &[u32]) {
        match *ids {
            [a, b, c] => self.indices.extend([a, b, c]),
            [a, b, c, d] => self.indices.extend([a, b, c, a, c, d]),
            _ => {
                let mut p = DVec3::ZERO;
                let mut n = DVec3::ZERO;
                for &id in ids {
                    p += self.point(id);
                    n += DVec3::from_array(self.normals[id as usize].map(f64::from));
                }
                let hub = self.vertex(p / ids.len() as f64, n.try_normalize().unwrap_or(DVec3::Y));
                for (i, &id) in ids.iter().enumerate() {
                    self.indices.extend([hub, id, ids[(i + 1) % ids.len()]]);
                }
            }
        }
    }
}
