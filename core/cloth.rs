use crate::{Indices, Numbers, TICK, export};
use glam::DVec3;
use std::collections::HashMap;

struct Link {
    a: u32,
    b: u32,
    rest: f64,
    stiffness: f64,
}

/// Position-based sheet with structural edges and a spring across each shared edge.
#[export]
pub struct Fabric {
    pos: Vec<DVec3>,
    prev: Vec<DVec3>,
    weight: Vec<f64>,
    links: Vec<Link>,
    floor: f64,
    left: f64,
}

#[export]
pub fn fabric(positions: Numbers, triangles: Indices, bend: f64, floor: f64) -> Option<Fabric> {
    let pos: Vec<_> = positions
        .as_chunks::<3>()
        .0
        .iter()
        .copied()
        .map(DVec3::from_array)
        .collect();
    let mut used = vec![false; pos.len()];
    let mut edges = HashMap::with_capacity(triangles.len() / 2);
    let mut links = Vec::with_capacity(triangles.len());
    for face in triangles.as_chunks::<3>().0 {
        for j in 0..3 {
            let (a, b, c) = (face[j], face[(j + 1) % 3], face[(j + 2) % 3]);
            *used.get_mut(a as usize)? = true;
            let (a, b, stiffness) = match edges.entry((a.min(b), a.max(b))) {
                std::collections::hash_map::Entry::Vacant(slot) => {
                    slot.insert(c);
                    (a, b, 1.)
                }
                std::collections::hash_map::Entry::Occupied(slot) => (c, *slot.get(), bend),
            };
            let rest = crate::length(*pos.get(a as usize)? - *pos.get(b as usize)?);
            if rest > 0. && stiffness > 0. {
                links.push(Link {
                    a,
                    b,
                    rest,
                    stiffness,
                });
            }
        }
    }
    if used.contains(&false) {
        return None;
    }
    Some(Fabric {
        prev: pos.clone(),
        weight: vec![1.; pos.len()],
        pos,
        links,
        floor,
        left: 0.,
    })
}

#[export]
pub fn pin(f: &mut Fabric, i: u32, fixed: bool, x: Option<f64>, y: Option<f64>, z: Option<f64>) {
    let i = i as usize;
    if let (Some(x), Some(y), Some(z)) = (x, y, z) {
        f.pos[i] = DVec3::new(x, y, z);
    }
    f.prev[i] = f.pos[i];
    f.weight[i] = if fixed { 0. } else { 1. };
}

#[export]
pub fn kick(f: &mut Fabric, i: u32, x: f64, y: f64, z: f64) {
    let i = i as usize;
    if f.weight[i] != 0. {
        f.prev[i] -= DVec3::new(x, y, z) * TICK;
    }
}

impl Fabric {
    fn satisfy(&mut self, reverse: bool) {
        for i in 0..self.links.len() {
            let l = &self.links[if reverse { self.links.len() - 1 - i } else { i }];
            let (a, b) = (l.a as usize, l.b as usize);
            let sum = self.weight[a] + self.weight[b];
            if sum == 0. {
                continue;
            }
            let delta = self.pos[b] - self.pos[a];
            let d = delta.length();
            if d == 0. {
                continue;
            }
            let k = l.stiffness * (1. - l.rest / d);
            if sum == 2. {
                let half = delta * (0.5 * k);
                self.pos[a] += half;
                self.pos[b] -= half;
            } else if self.weight[a] != 0. {
                self.pos[a] += delta * k;
            } else {
                self.pos[b] -= delta * k;
            }
        }
        for (p, w) in self.pos.iter_mut().zip(&self.weight) {
            if *w > 0. {
                p.y = p.y.max(self.floor);
            }
        }
    }
}

#[export]
pub fn cloth(f: &mut Fabric, seconds: f64, x: f64, y: f64, z: f64) {
    let offset = DVec3::new(x, y, z) * TICK * TICK;
    f.left += seconds;
    while f.left >= TICK - 1e-10 {
        f.left -= TICK;
        for ((p, prev), w) in f.pos.iter_mut().zip(&mut f.prev).zip(&f.weight) {
            if *w > 0. {
                let v = (*p - *prev) * 0.993 + offset;
                *prev = *p;
                *p += v;
            }
        }
        // Alternating direction avoids bias toward the first edge.
        for pass in 0..6 {
            f.satisfy(pass % 2 == 1)
        }
    }
}

#[cfg_attr(target_arch = "wasm32", export)]
pub fn vertices(f: &Fabric, positions: &mut [f32]) {
    for (p, v) in positions.as_chunks_mut::<3>().0.iter_mut().zip(&f.pos) {
        p.copy_from_slice(&v.as_vec3().to_array());
    }
}
