use crate::{
    Numbers, Result, export,
    field::{Grid, count},
    invalid,
    surface::Surface,
};
use glam::DVec3;

const SUPPORT: f64 = 3.12;

fn limits(particles: &[[f64; 4]], padding: f64) -> (DVec3, DVec3) {
    let mut lo = DVec3::splat(f64::INFINITY);
    let mut hi = -lo;
    for p in particles {
        let c = DVec3::from_slice(p);
        let radius = SUPPORT * p[3] + padding;
        lo = lo.min(c - radius);
        hi = hi.max(c + radius);
    }
    (lo, hi)
}

// Include one interpolation cell when framing the full moving surface.
#[cfg_attr(target_arch = "wasm32", export)]
pub fn include(drops: Numbers, spacing: f64, bounds: &mut [f64]) -> Result<()> {
    let [min, max] = bounds.as_chunks_mut::<3>().0 else {
        return Err(invalid("Expected two corners for the bounds"));
    };
    let (lo, hi) = limits(drops.as_chunks::<4>().0, spacing);
    *min = lo.min(DVec3::from_array(*min)).to_array();
    *max = hi.max(DVec3::from_array(*max)).to_array();
    Ok(())
}

#[export]
pub fn skin(drops: Numbers, spacing: f64, volume: Option<f64>) -> Result<Surface> {
    let particles = drops.as_chunks::<4>().0;
    if particles.is_empty() {
        return Err(invalid("Emit live particles before making a skin"));
    }
    let (lo, hi) = limits(particles, 0.);
    // A world-aligned grid avoids drift as the liquid moves.
    let low = (lo / spacing).floor();
    let size = ((hi / spacing).ceil() + 1. - low).as_usizevec3().to_array();
    let [nx, ny, nz] = size;
    let mut values = vec![0f32; count(size)?];
    for p in particles {
        let center = DVec3::from_slice(p) / spacing - low;
        let r = SUPPORT * p[3] / spacing;
        let inv = 1. / (r * r);
        let [cx, cy, cz] = center.to_array();
        let [x0, y0, z0] = (center - r).ceil().as_usizevec3().to_array();
        let [x1, y1, z1] = (center + r + 1.).as_usizevec3().to_array();
        for z in z0..nz.min(z1) {
            for y in y0..ny.min(y1) {
                let d = (cz - z as f64).powi(2) + (cy - y as f64).powi(2);
                let row = nx * (y + ny * z);
                for x in x0..nx.min(x1) {
                    let w = 1. - (d + (x as f64 - cx).powi(2)) * inv;
                    if w > 0. {
                        let v = &mut values[row + x];
                        *v = (*v as f64 - w * w * w) as f32;
                    }
                }
            }
        }
    }
    let grid = Grid {
        min: low * spacing,
        step: DVec3::splat(spacing),
        size,
        values: &values,
    };
    match volume {
        // An isolated drop crosses this level exactly at its radius.
        None => grid.contour(-(1. - 1. / (SUPPORT * SUPPORT)).powi(3)),
        Some(volume) => fit(&grid, volume, volume / spacing.powi(3)),
    }
}

// Estimate a density level from the filled cell count. A bracketed secant
// iteration corrects for curvature using the signed volume of the mesh.
fn fit(grid: &Grid<'_>, volume: f64, cells: f64) -> Result<Surface> {
    let fail = || {
        invalid("Cannot fit the requested volume. Use finer spacing or check the particle radii")
    };
    let rank = cells.round() as usize;
    if rank == 0 || rank >= grid.values.len() {
        return Err(fail());
    }
    let mut sample = grid.values.to_vec();
    let (lower, &mut at, _) = sample.select_nth_unstable_by(rank, f32::total_cmp);
    if at >= 0. {
        return Err(fail());
    }
    let mut lo = lower.iter().copied().fold(at, f32::min) as f64;
    let below = lower.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let mut level = (at as f64 + below as f64) * 0.5;
    let (mut hi, mut previous, mut last) = (0., level, 0.);
    for i in 0..10 {
        let mesh = grid.contour(level)?;
        let actual = mesh.volume();
        if (actual - volume).abs() < 0.005 * volume {
            return Ok(mesh);
        }
        if actual < volume {
            lo = level
        } else {
            hi = level
        }
        let next = if i == 0 {
            let k = (cells * volume / actual).round() as usize;
            if k < sample.len() {
                *sample.select_nth_unstable_by(k, f32::total_cmp).1 as f64
            } else {
                f64::NAN
            }
        } else {
            level + (level - previous) * (volume - actual) / (actual - last)
        };
        (previous, last) = (level, actual);
        level = if next > lo && next < hi {
            next
        } else {
            (lo + hi) * 0.5
        };
    }
    Err(fail())
}
