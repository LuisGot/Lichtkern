//! Evaluate authored curves in the source precision of the consumer.
//! GLB works in f32. Frame clocks and TypeScript callbacks work in f64.
use crate::{Numbers, Result, export, invalid};
use num_traits::Float;

#[derive(Clone, Copy)]
#[cfg_attr(
    not(target_arch = "wasm32"),
    derive(serde::Serialize, serde::Deserialize),
    serde(rename_all = "lowercase")
)]
pub enum Ease {
    Linear,
    Smooth,
    Step,
    Cubic,
}

pub fn at<T: Float>(keys: &[[T; 2]], ease: Ease, time: T) -> T {
    interpolate(keys, ease, time, keys.partition_point(|k| k[0] <= time))
}

fn interpolate<T: Float>(keys: &[[T; 2]], ease: Ease, time: T, i: usize) -> T {
    if i == 0 {
        return keys[0][1];
    }
    let [a, x] = keys[i - 1];
    if i == keys.len() || matches!(ease, Ease::Step) {
        return x;
    }
    let [b, y] = keys[i];
    let t = (time - a) / (b - a);
    if matches!(ease, Ease::Linear) {
        return x + (y - x) * t;
    }
    let one = T::one();
    let two = one + one;
    if matches!(ease, Ease::Smooth) {
        return x + (y - x) * (t * t * (two + one - two * t));
    }
    let smooth = x + (y - x) * t * t * (two + one - two * t);

    // Shape-preserving Hermite interpolation. At a reversal or plateau
    // the tangent must be zero so a bounded track cannot overshoot.
    let tangent = |j: usize| {
        let [u, v] = keys[j.saturating_sub(1)];
        let [s, q] = keys[j];
        let [w, z] = keys[(j + 1).min(keys.len() - 1)];
        if j == 0 || j + 1 == keys.len() {
            return (z - v) / (w - u);
        }
        let left = (q - v) / (s - u);
        let right = (z - q) / (w - s);
        if left * right <= T::zero() {
            return T::zero();
        }
        let l = two * (w - s) + (s - u);
        let r = two * (s - u) + (w - s);
        (l + r) / (l / left + r / right)
    };
    let lift = (b - a) * t * (one - t) * ((one - t) * tangent(i - 1) - t * tangent(i));
    (smooth + lift).max(x.min(y)).min(x.max(y))
}

#[export]
pub fn curve(keys: Numbers, ease: String, first: f64, fps: f64, count: u32) -> Result<Numbers> {
    if !first.is_finite() || !(fps > 0. && fps.is_finite()) {
        return Err(invalid("Expected a finite start and positive frame rate"));
    }
    let (keys, tail) = keys.as_chunks::<2>();
    if !tail.is_empty()
        || keys.len() < 2
        || !keys.windows(2).all(|p| p[0][0] < p[1][0])
        || !keys.iter().flatten().all(|x| x.is_finite())
    {
        return Err(invalid("Invalid keyframe times or values"));
    }
    let ease = match ease.as_str() {
        "linear" => Ease::Linear,
        "step" => Ease::Step,
        "smooth" => Ease::Smooth,
        "cubic" => Ease::Cubic,
        _ => return Err(invalid("Use linear, step, smooth or cubic easing")),
    };
    // A window can start anywhere, then advances monotonically.
    let mut next = keys.partition_point(|k| k[0] <= first / fps);
    let mut values = Vec::with_capacity(count as usize);
    for frame in 0..count {
        let time = (first + frame as f64) / fps;
        while next < keys.len() && keys[next][0] <= time {
            next += 1;
        }
        values.push(interpolate(keys, ease, time, next));
    }
    Ok(crate::array(values))
}
