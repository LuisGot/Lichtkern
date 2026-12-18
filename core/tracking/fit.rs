use super::{Image, Reference, Sample};
use crate::{Result, invalid, projection::Projection};

type Row = [f64; 11];
type System = [Row; 10];

// Eight projective and two photometric unknowns. Normalize each column
// so gain and perspective have comparable scales in the solve.
fn solve(a: &mut System) -> Result<[f64; 10]> {
    let mut scale = std::array::from_fn(|i| {
        if a[i][i] == 0. {
            1.
        } else {
            1. / a[i][i].sqrt()
        }
    });
    for i in 0..10 {
        for j in i..10 {
            let value = a[i][j] * scale[i] * scale[j];
            a[i][j] = value;
            a[j][i] = value;
        }
        a[i][10] *= scale[i];
    }
    for i in 0..10 {
        let pivot = a[i][i];
        if pivot <= 1e-9 || !pivot.is_finite() {
            return Err(invalid("Not enough detail on the tracked plane"));
        }
        for v in &mut a[i][i + 1..] {
            *v /= pivot;
        }
        let base = a[i];
        for (j, row) in a.iter_mut().enumerate() {
            if i == j {
                continue;
            }
            let f = row[i];
            for k in i + 1..11 {
                row[k] -= f * base[k];
            }
        }
    }
    for i in 0..10 {
        scale[i] *= a[i][10];
    }
    Ok(scale)
}

impl Reference {
    pub(super) fn align(&self, image: Image<'_>, matrix: &mut Projection) -> Result<()> {
        let factor = self.factor;
        let m = &mut matrix.0;
        let mut light = vec![0.; self.cells];
        let mut sums = vec![[0.; 11]; self.cells];
        let (mut gain, mut bias) = (1., 0.);
        for iter in 0..9 {
            let mut a = [[0.; 11]; 10];
            sums.fill([0.; 11]);
            let (mut good, mut count) = (0., 0.);
            for &Sample {
                u,
                v,
                target,
                du,
                dv,
                cell,
            } in &self.samples
            {
                let iw = 1. / ((1. + m[6] * u + m[7] * v) * factor);
                let x = iw * (m[0] * u + m[1] * v + m[2]);
                let y = iw * (m[3] * u + m[4] * v + m[5]);
                if !image.inside(x, y) {
                    continue;
                }
                let (luma, dx, dy) = image.sample(x, y);
                let dist = target * gain + bias - luma;
                let err = dist - light[cell];
                // Average reference and observed gradients in the new camera.
                let a0 = m[0] - x * factor * m[6];
                let a1 = m[1] - x * factor * m[7];
                let b0 = m[3] - y * factor * m[6];
                let b1 = m[4] - y * factor * m[7];
                let inv = 0.5 * gain / (a0 * b1 - a1 * b0);
                let gx = 0.25 * iw * dx + inv * (b1 * du - b0 * dv);
                let gy = 0.25 * iw * dy + inv * (a0 * dv - a1 * du);
                let gz = -(x * gx + y * gy) * factor;
                let j = [
                    gx * u,
                    gx * v,
                    gx,
                    gy * u,
                    gy * v,
                    gy,
                    gz * u,
                    gz * v,
                    -target,
                    -1.,
                    dist,
                ];
                let r = err / if iter < 2 { 32. } else { 9. };
                let weight = 1. / (1. + r * r);
                let sum = &mut sums[cell];
                sum[10] += dist * weight;
                for k in 0..10 {
                    let w = j[k] * weight;
                    sum[k] += w;
                    for l in k..11 {
                        a[k][l] += w * j[l];
                    }
                }
                count += 1.;
                if err.abs() < 20. {
                    good += 1.;
                }
            }
            if count < (self.samples.len() as f64) * 0.48 || count < 24. {
                return Err(invalid("Plane left the frame"));
            }
            // Eliminate local brightness offsets before the 10x10 solve.
            // Weak priors stabilize empty patches and low-contrast prints.
            if self.cells > 1 && factor <= 4. {
                for sum in &sums {
                    let inv = 1. / (0.12 - sum[9]);
                    for k in 0..10 {
                        let w = sum[k] * inv;
                        for l in k..11 {
                            a[k][l] -= w * sum[l];
                        }
                    }
                }
            }
            a[8][8] += count * 30.;
            a[8][10] += count * 30. * (1. - gain);
            let step = solve(&mut a)?;
            if factor <= 4. {
                for (offset, sum) in light.iter_mut().zip(&sums) {
                    let mut e = sum[10];
                    for k in 0..10 {
                        e -= step[k] * sum[k];
                    }
                    *offset = e / (0.12 - sum[9]);
                }
            }
            let mut motion = 0.;
            for k in 0..8 {
                m[k] += step[k];
                motion += step[k].abs();
            }
            gain += step[8];
            bias += step[9];
            if motion < 0.03 || iter == 8 {
                if factor == 1. && (good < count * 0.55 || !(0.24..=4.).contains(&gain)) {
                    return Err(invalid("Lost the surface detail"));
                }
                break;
            }
        }
        Ok(())
    }
}
