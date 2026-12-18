use crate::{Numbers, Result, TICK, array, export, invalid};
use bytemuck::{Pod, Zeroable};
use glam::DVec3;

mod contact;
use contact::{Barrier, Contacts};

/// The TypeScript pool packs its mutable bodies once per step.
#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct Particle {
    p: DVec3,
    v: DVec3,
    radius: f64,
    life: f64,
}

#[export]
pub struct Pool {
    lo: DVec3,
    hi: DVec3,
    bounce: f64,
    fluid: Option<Pressure>,
    contacts: Option<Contacts>,
}

#[export]
pub fn pool(n: u32, fluid: bool, lo: Numbers, hi: Numbers, bounce: f64) -> Pool {
    Pool {
        lo: DVec3::from_slice(&lo),
        hi: DVec3::from_slice(&hi),
        bounce,
        fluid: fluid.then(|| Pressure::new(n as usize)),
        contacts: None,
    }
}

/// One point is a spherical bumper. A polyline is a union of capsules.
#[export]
pub fn barrier(pool: &mut Pool, points: Numbers, radius: f64, bounce: f64) -> Result<()> {
    let (path, tail) = points.as_chunks::<3>();
    if !tail.is_empty()
        || path.is_empty()
        || !points.iter().all(|n| n.is_finite())
        || !radius.is_finite()
        || radius <= 0.
        || !(0. ..=1.).contains(&bounce)
    {
        return Err(invalid(
            "Use finite collider points, a positive radius and bounce from 0 to 1",
        ));
    }
    let contacts = pool.contacts.get_or_insert_default();
    let segment = |a, b| Barrier::new(DVec3::from_array(a), DVec3::from_array(b), radius, bounce);
    if let [point] = path {
        contacts.add(segment(*point, *point));
    } else {
        for p in path.windows(2) {
            contacts.add(segment(p[0], p[1]));
        }
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", export)]
pub fn advance(
    pool: &mut Pool,
    values: &mut [f64],
    seconds: f64,
    gx: f64,
    gy: f64,
    gz: f64,
) -> Result<f64> {
    let gravity = DVec3::new(gx, gy, gz);
    if !gravity.is_finite() {
        return Err(invalid("Use a finite gravity vector"));
    }
    let ticks = ((seconds + 1e-10) / TICK).floor();
    if !(0. ..=u32::MAX as f64).contains(&ticks) {
        return Err(invalid("Invalid or excessive time step"));
    }
    let particles: &mut [Particle] =
        bytemuck::try_cast_slice_mut(values).map_err(|_| invalid("Invalid particle buffer"))?;
    if pool
        .fluid
        .as_ref()
        .is_some_and(|pressure| pressure.link.len() != particles.len())
    {
        return Err(invalid("Particle count changed during simulation"));
    }
    let half = gravity * 0.5 * TICK;
    for _ in 0..ticks as u32 {
        if let Some(contacts) = &mut pool.contacts {
            contacts.starts.clear();
            contacts.starts.extend(particles.iter().map(|p| p.p));
        }
        for p in particles.iter_mut().filter(|p| p.life > 0.) {
            p.life = if p.life <= TICK + 1e-10 {
                0.
            } else {
                p.life - TICK
            };
            p.p += (p.v + half) * TICK;
            p.v += gravity * TICK;
        }
        if let Some(fluid) = &mut pool.fluid {
            fluid.relax(particles);
        }
        if let Some(contacts) = &pool.contacts {
            contacts.solve(particles);
        }
        for p in particles.iter_mut().filter(|p| p.life > 0.) {
            for k in 0..3 {
                if p.p[k] - p.radius < pool.lo[k] {
                    p.p[k] = pool.lo[k] + p.radius;
                    p.v[k] = p.v[k].abs() * pool.bounce;
                } else if p.p[k] + p.radius > pool.hi[k] {
                    p.p[k] = pool.hi[k] - p.radius;
                    p.v[k] = -p.v[k].abs() * pool.bounce;
                }
            }
        }
    }
    Ok(seconds - ticks * TICK)
}

/// Compact live coordinates for surface construction. A recording only needs
/// position and radius after a frame, never a copy of every body's velocity.
#[export]
pub fn drops(values: Numbers) -> Result<Numbers> {
    let particles: &[Particle] =
        bytemuck::try_cast_slice(&values).map_err(|_| invalid("Invalid particle buffer"))?;
    let mut points = Vec::with_capacity(particles.len() * 4);
    for p in particles.iter().filter(|p| p.life > 0.) {
        points.extend(p.p.to_array());
        points.push(p.radius);
    }
    if points.is_empty() {
        return Err(invalid("Emit live particles before making a skin"));
    }
    Ok(array(points))
}

struct Pair {
    i: u32,
    j: u32,
    gradient: f64,
}

/// The 27 neighboring cells have distinct buckets modulo 32. A distance
/// check filters more distant cells that collide in the hash table.
fn hash(x: u32, y: u32, z: u32) -> u32 {
    x.wrapping_mul(0xc2b2ae29)
        .wrapping_add(y.wrapping_mul(0x9e3779a3))
        .wrapping_add(z)
}

struct Pressure {
    grid: Vec<u32>,
    offsets: [u32; 27],
    link: Vec<u32>,
    pairs: Vec<Pair>,
    density: Vec<f64>,
    norms: Vec<f64>,
    shifts: Vec<DVec3>,
}

impl Pressure {
    fn new(n: usize) -> Self {
        Self {
            grid: vec![u32::MAX; (n * 8).max(32).next_power_of_two()],
            offsets: std::array::from_fn(|i| {
                let j = i as u32;
                hash(
                    (j / 9).wrapping_sub(1),
                    (j / 3 % 3).wrapping_sub(1),
                    (j % 3).wrapping_sub(1),
                )
            }),
            link: vec![0; n],
            pairs: Vec::new(),
            density: vec![0.; n],
            norms: vec![0.; n],
            shifts: vec![DVec3::ZERO; n],
        }
    }

    fn neighbors(&mut self, ps: &[Particle]) {
        let reach = ps
            .iter()
            .filter(|p| p.life > 0.)
            .map(|p| 4. * p.radius)
            .fold(0., f64::max);
        self.pairs.clear();
        if reach == 0. {
            return;
        }
        self.grid.fill(u32::MAX);
        let mask = self.grid.len() - 1;
        for (i, p) in ps.iter().enumerate() {
            if p.life == 0. {
                continue;
            }
            // Wrap cell coordinates by integer bits even far from the origin.
            let [x, y, z] = p.p.to_array().map(|v| (v / reach).floor() as i64 as u32);
            let key = hash(x, y, z);
            for &offset in &self.offsets {
                let mut j = self.grid[key.wrapping_add(offset) as usize & mask];
                while j != u32::MAX {
                    let q = ps[j as usize];
                    let rest = p.radius + q.radius;
                    if (p.p - q.p).length_squared() < 4. * rest * rest {
                        self.pairs.push(Pair {
                            i: i as u32,
                            j,
                            gradient: 0.,
                        });
                    }
                    j = self.link[j as usize];
                }
            }
            let slot = key as usize & mask;
            self.link[i] = self.grid[slot];
            self.grid[slot] = i as u32;
        }
    }

    fn relax(&mut self, ps: &mut [Particle]) {
        // Neighbor membership stays fixed for one tick. Recompute the density
        // gradient after each correction before projecting pressure again.
        self.neighbors(ps);
        if self.pairs.is_empty() {
            return;
        }
        let (rho, norms, shifts) = (&mut self.density, &mut self.norms, &mut self.shifts);
        for _ in 0..3 {
            rho.fill(1.);
            norms.fill(0.);
            shifts.fill(DVec3::ZERO);
            for pair in &mut self.pairs {
                let (i, j) = (pair.i as usize, pair.j as usize);
                let delta = ps[i].p - ps[j].p;
                let reach = 2. * (ps[i].radius + ps[j].radius);
                let r2 = delta.length_squared();
                let w = (1. - r2 / (reach * reach)).max(0.);
                let g = 6. * w * w / (reach * reach);
                pair.gradient = g;
                rho[i] += w * w * w;
                rho[j] += w * w * w;
                norms[i] += g * g * r2;
                norms[j] += g * g * r2;
                shifts[i] += delta * g;
                shifts[j] -= delta * g;
            }
            for (i, k) in rho.iter_mut().enumerate() {
                *k = if *k <= 7.1 {
                    0.
                } else {
                    (*k - 7.1)
                        / (shifts[i].length_squared() + norms[i] + 0.024 / ps[i].radius.powi(2))
                };
            }
            shifts.fill(DVec3::ZERO);
            for pair in &self.pairs {
                let (i, j) = (pair.i as usize, pair.j as usize);
                let (p, q) = (&ps[i], &ps[j]);
                let delta = p.p - q.p;
                let d = delta.length();
                let rest = p.radius + q.radius;
                let w = (1. - d / (2. * rest)).max(0.);
                let squeeze = (0.981 * rest - d).max(0.) * 0.13;
                let pull = (squeeze - 0.00091 * rest * w).min(0.);
                let (delta, d) = if d == 0. { (DVec3::X, 1.) } else { (delta, d) };
                let correction = (squeeze + pull) / d + 0.33 * (rho[i] + rho[j]) * pair.gradient;
                let shift = delta * correction + (q.v - p.v) * (0.0084 * w * TICK);
                shifts[i] += shift;
                shifts[j] -= shift;
            }
            for (p, delta) in ps.iter_mut().zip(shifts.iter()) {
                p.p += *delta;
                p.v += *delta * (0.44 / TICK);
            }
        }
    }
}
