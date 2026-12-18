//! Unit square to a clockwise image quad. The bottom-right coefficient
//! is one. Inverse mapping uses homogeneous coordinates, so the common
//! determinant cancels when dividing by w.
use crate::{Result, invalid};

#[derive(Clone, Copy)]
pub struct Projection(pub [f64; 8]);

impl Projection {
    pub fn from_corners(quad: &[f64]) -> Result<Self> {
        let &[x, y, a, b, c, d, e, f] = quad else {
            return Err(invalid("Use four corners"));
        };
        let dx = x - a + c - e;
        let dy = y - b + d - f;
        let det = (a - c) * (f - d) - (e - c) * (b - d);
        let g = (dx * (f - d) - dy * (e - c)) / det;
        let h = (dy * (a - c) - dx * (b - d)) / det;
        if !(det.abs() > 1e-6
            && 1. + g.min(h).min(g + h) > 0.0001
            && quad.iter().all(|x| x.is_finite()))
        {
            return Err(invalid("Use four corners of a convex plane in order"));
        }
        Ok(Self([
            a - x + g * a,
            e - x + h * e,
            x,
            b - y + g * b,
            f - y + h * f,
            y,
            g,
            h,
        ]))
    }

    pub fn point(&self, u: f64, v: f64) -> [f64; 2] {
        let [a, b, c, d, e, f, g, h] = self.0;
        let w = 1. + g * u + h * v;
        [(a * u + b * v + c) / w, (d * u + e * v + f) / w]
    }

    pub fn inverse(&self) -> [f64; 9] {
        let [a, b, c, d, e, f, g, h] = self.0;
        [
            e - f * h,
            c * h - b,
            b * f - c * e,
            f * g - d,
            a - c * g,
            c * d - a * f,
            d * h - e * g,
            b * g - a * h,
            a * e - b * d,
        ]
    }
}
