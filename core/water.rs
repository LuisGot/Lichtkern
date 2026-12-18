use crate::export;

/// Damped wave equation with reflecting boundaries. Keep both grids in the
/// solver. A live frame needs only the new Y components.
#[export]
pub struct Tank {
    nx: usize,
    nz: usize,
    sx: f64,
    sz: f64,
    h: f64,
    kx: f64,
    kz: f64,
    decay: f64,
    left: f64,
    y: Vec<f64>,
    velocity: Vec<f64>,
    active: Option<[usize; 4]>,
}

#[export]
pub fn water(nx: u32, nz: u32, width: f64, depth: f64, speed: f64, damping: f64) -> Tank {
    let (nx, nz) = (nx as usize, nz as usize);
    let (sx, sz) = (nx as f64 / width, nz as f64 / depth);
    // Subdivide the 120 Hz clock to satisfy the two-dimensional CFL limit.
    let h = 1. / (120. * (speed * sx.hypot(sz) / 96.).ceil().max(1.));
    let count = (nx + 1) * (nz + 1);
    Tank {
        nx,
        nz,
        sx,
        sz,
        h,
        kx: (speed * sx).powi(2) * h,
        kz: (speed * sz).powi(2) * h,
        decay: (-damping * h).exp(),
        left: 0.,
        y: vec![0.; count],
        velocity: vec![0.; count],
        active: None,
    }
}

#[export]
pub fn drop(t: &mut Tank, x: f64, z: f64, radius: f64, height: f64) {
    if height == 0. {
        return;
    }
    let r = radius.max(1.5 / t.sx.min(t.sz));
    let (rx, rz) = (r * t.sx, r * t.sz);
    let (u, v) = (x * t.sx + t.nx as f64 / 2., t.nz as f64 / 2. - z * t.sz);
    let x0 = (u - rx).ceil() as usize;
    let x1 = ((u + rx).floor() as usize).min(t.nx);
    let z0 = (v - rz).ceil() as usize;
    let z1 = ((v + rz).floor() as usize).min(t.nz);
    // Balance the crest with a trough of equal volume, even at a wall.
    let (mut a, mut b) = (0., 0.);
    for pass in 0..2 {
        for j in z0..=z1 {
            for i in x0..=x1 {
                let d = ((i as f64 - u) / rx).powi(2) + ((j as f64 - v) / rz).powi(2);
                if d >= 1. {
                    continue;
                }
                let w = (1. - d).powi(2);
                if pass == 0 {
                    a += w;
                    b += w * d;
                } else {
                    t.y[i + j * (t.nx + 1)] += height * w * (1. - d * a / b);
                }
            }
        }
        if b == 0. {
            return;
        }
    }
    t.active = Some(match t.active {
        Some([l, r, top, bot]) => [x0.min(l), x1.max(r), z0.min(top), z1.max(bot)],
        None => [x0, x1, z0, z1],
    });
}

#[export]
pub fn height(t: &Tank, x: f64, z: f64) -> f64 {
    let u = (x * t.sx + t.nx as f64 / 2.).clamp(0., t.nx as f64);
    let v = (t.nz as f64 / 2. - z * t.sz).clamp(0., t.nz as f64);
    let i = (u as usize).min(t.nx - 1);
    let j = (v as usize).min(t.nz - 1);
    let sample = |row| {
        let k: usize = i + row * (t.nx + 1);
        t.y[k] + (u - i as f64) * (t.y[k + 1] - t.y[k])
    };
    (1. - v + j as f64) * sample(j) + (v - j as f64) * sample(j + 1)
}

#[export]
pub fn waves(t: &mut Tank, seconds: f64) {
    t.left += seconds;
    let stride = t.nx + 1;
    while t.left >= t.h * (1. - 1e-9) {
        t.left -= t.h;
        let Some([l, r, top, bottom]) = t.active else {
            continue;
        };
        let (x0, x1) = (l.saturating_sub(1), (r + 1).min(t.nx));
        let (z0, z1) = (top.saturating_sub(1), (bottom + 1).min(t.nz));
        t.active = Some([x0, x1, z0, z1]);
        for j in z0..=z1 {
            let at = j * stride;
            let y = &t.y[at..at + stride];
            let top = at.saturating_sub(stride);
            let above = &t.y[top..top + stride];
            let bottom = at + (if j == t.nz { 0 } else { stride });
            let below = &t.y[bottom..bottom + stride];
            let velocity = &mut t.velocity[at..at + stride];
            let mut push = |i: usize, prev: usize, next: usize| {
                let twice = 2. * y[i];
                let force =
                    t.kx * (y[prev] + y[next] - twice) + t.kz * (above[i] + below[i] - twice);
                velocity[i] = t.decay * (velocity[i] + force);
            };
            push(x0, x0, x0 + 1);
            for i in x0 + 1..x1 {
                push(i, i - 1, i + 1);
            }
            push(x1, x1 - 1, x1);
        }
        let range = z0 * stride..(z1 + 1) * stride;
        for (y, v) in t.y[range.clone()].iter_mut().zip(&t.velocity[range]) {
            *y += t.h * v;
        }
    }
}

#[cfg_attr(target_arch = "wasm32", export)]
pub fn heights(t: &Tank, positions: &mut [f32]) {
    for (p, y) in positions.as_chunks_mut::<3>().0.iter_mut().zip(&t.y) {
        p[1] = *y as f32;
    }
}

#[test]
fn restricting_the_wavefront_matches_a_full_grid_at_walls_and_corners() {
    let make = || water(80, 31, 2., 1., 3.2, 0.8);
    let (mut sparse, mut dense) = (make(), make());
    for (x, z) in [(1., -0.5), (-1., 0.07), (0.14, 0.39)] {
        drop(&mut sparse, x, z, 0.09, 0.2);
        drop(&mut dense, x, z, 0.09, 0.2);
        dense.active = Some([0, dense.nx, 0, dense.nz]);
        for dt in [0.001, 0.023, 0.082, 0.31] {
            waves(&mut sparse, dt);
            waves(&mut dense, dt);
            assert_eq!(sparse.y, dense.y);
            assert!(sparse.y.iter().sum::<f64>().abs() < 1e-10);
        }
    }
}
