//! Swept balls with variable radius. Blend a complete stroke once, so
//! subdividing a path cannot leave a seam at each new brush sample.
use crate::{
    Numbers, Result, export,
    field::{Grid, count},
    invalid, length,
    surface::Surface,
};
use glam::DVec3;

#[derive(Clone, Copy)]
struct Point {
    center: DVec3,
    r: f64,
}

impl From<&[f64; 4]> for Point {
    fn from(p: &[f64; 4]) -> Self {
        Self {
            center: DVec3::from_slice(p),
            r: p[3],
        }
    }
}

struct Brush {
    min: DVec3,
    size: [usize; 3],
    spacing: f64,
    margin: f64,
    values: Vec<f32>,
    touched: Vec<u32>,
    distance: Vec<f32>,
}

impl Brush {
    fn sweep(&mut self, a: Point, b: Point, first: bool, next: Option<Point>) {
        let delta = b.center - a.center;
        let len = length(delta);
        let dr = b.r - a.r;
        if len > 0. && dr.abs() >= len {
            let outer = if dr > 0. { b } else { a };
            self.sweep(outer, outer, true, None);
            return;
        }
        let (step, margin) = (self.spacing, self.margin);
        let start = (((a.center - a.r).min(b.center - b.r) - margin - self.min) / step)
            .ceil()
            .max(DVec3::ZERO);
        let end = (((a.center + a.r).max(b.center + b.r) + margin - self.min) / step).floor();
        if start.cmpgt(end).any() {
            return;
        }
        let [nx, ny, nz] = self.size;
        let [x0, y0, z0] = start.as_usizevec3().to_array();
        let [x1, y1, z1] = end.as_usizevec3().to_array();
        let (axis, slope, r) = if len > 0. {
            (delta / len, dr / len, a.r)
        } else {
            (DVec3::ZERO, 0., a.r.max(b.r))
        };
        let cosine = (1. - slope * slope).sqrt();

        // Shared endpoints belong to the incoming segment unless the next
        // segment is closer. Pad clip planes for the change in direction.
        let slack = step * 1e-6;
        let start_h = if first || len == 0. {
            f64::NEG_INFINITY
        } else {
            -slope.max(0.) * (a.r + margin) - slack
        };
        let mut end_h = f64::INFINITY;
        if let Some(next) = next
            && len > 0.
        {
            let v = next.center - b.center;
            let l = length(v);
            if l > (next.r - b.r).abs() {
                let turn = length(v / l - axis);
                end_h =
                    len + 0f64.max(-slope).max(turn - (next.r - b.r) / l) * (b.r + margin) + slack;
            }
        }

        let inverse = 1. / (axis.x * step);
        for z in z0..=z1.min(nz - 1) {
            let qz = self.min.z + z as f64 * step - a.center.z;
            for y in y0..=y1.min(ny - 1) {
                let qy = self.min.y + y as f64 * step - a.center.y;
                let yz = qy * qy + qz * qz;
                let along = qy * axis.y + qz * axis.z;
                let (mut from, mut to) = (x0, x1.min(nx - 1));
                if axis.x.abs() > 0.01 {
                    let offset = along + (self.min.x - a.center.x) * axis.x;
                    let (lo, hi) = if axis.x > 0. {
                        (start_h, end_h)
                    } else {
                        (end_h, start_h)
                    };
                    from = from.max(((lo - offset) * inverse).floor() as usize);
                    to = to.min(((hi - offset) * inverse).ceil() as usize);
                }
                let row = nx * (y + ny * z);
                for x in from..=to {
                    let qx = self.min.x + x as f64 * step - a.center.x;
                    let d = if len == 0. {
                        (qx * qx + yz).sqrt() - r
                    } else {
                        let h = qx * axis.x + along;
                        if h < start_h || h > end_h {
                            continue;
                        }
                        // Minimize distance to the centreline minus its varying radius.
                        let q = DVec3::new(qx, qy, qz);
                        let radial = (q - axis * h).length();
                        let t = h + radial * slope / cosine;
                        if t <= 0. {
                            (qx * qx + yz).sqrt() - r
                        } else if t >= len {
                            (q - delta).length() - b.r
                        } else {
                            radial * cosine - h * slope - r
                        }
                    };
                    let i = row + x;
                    if d < margin && d < self.distance[i] as f64 {
                        if self.distance[i].is_infinite() {
                            self.touched.push(i as u32)
                        }
                        self.distance[i] = d as f32;
                    }
                }
            }
        }
    }

    fn stroke(&mut self, points: &[[f64; 4]], sign: f64, blend: f64) {
        if points.len() == 1 {
            let p = Point::from(&points[0]);
            self.sweep(p, p, true, None);
        }
        for (i, pair) in points.windows(2).enumerate() {
            self.sweep(
                (&pair[0]).into(),
                (&pair[1]).into(),
                i == 0,
                points.get(i + 2).map(Point::from),
            )
        }
        for idx in self.touched.drain(..) {
            let i = idx as usize;
            let a = sign * self.values[i] as f64;
            let b = self.distance[i] as f64;
            let h = blend - (a - b).abs();
            let join = if h > 0. { 0.25 * h * h / blend } else { 0. };
            self.values[i] = (sign * (a.min(b) - join)) as f32;
            self.distance[i] = f32::INFINITY;
        }
    }
}

/// Each stroke has a signed point count (negative for a cut) and a blend radius.
#[export]
pub fn sculpt(spacing: f64, strokes: Numbers, points: Numbers) -> Result<Surface> {
    let strokes = strokes.as_chunks::<2>().0;
    let points = points.as_chunks::<4>().0;
    let mut lo = DVec3::splat(f64::INFINITY);
    let mut hi = -lo;
    let mut feather = 0f64;
    let mut offset = 0;
    for &[n, blend] in strokes {
        let end = offset + n.abs() as usize;
        if end > points.len() {
            return Err(invalid("Missing brush points"));
        }
        if n > 0. {
            for p in &points[offset..end] {
                let p = Point::from(p);
                lo = lo.min(p.center - p.r);
                hi = hi.max(p.center + p.r);
            }
        }
        feather = feather.max(blend);
        offset = end;
    }
    let margin = feather + 3. * spacing;
    let min = ((lo - margin) / spacing).floor() * spacing;
    let size = (((hi + margin - min) / spacing).ceil() + 1.)
        .as_usizevec3()
        .to_array();
    let n = count(size)?;
    let mut brush = Brush {
        min,
        size,
        spacing,
        margin,
        values: vec![margin as f32; n],
        distance: vec![f32::INFINITY; n],
        touched: Vec::new(),
    };
    let mut offset = 0;
    for &[n, blend] in strokes {
        let end = offset + n.abs() as usize;
        brush.stroke(&points[offset..end], n.signum(), blend);
        offset = end;
    }
    Grid {
        min,
        size,
        step: DVec3::splat(spacing),
        values: &brush.values,
    }
    .contour(0.)
}
