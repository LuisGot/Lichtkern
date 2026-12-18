use crate::{Bytes, Floats, Indices, Numbers, Result, export, invalid, projection::Projection};
use std::sync::LazyLock;

fn channel(v: f64) -> u8 {
    v.round_ties_even() as u8
}

/// Centered differences wrap across both seams. A positive normal Y
/// points toward the top of an image.
#[export]
pub fn relief(z: Floats, width: u32, strength: f64) -> Result<Bytes> {
    let w = width as usize;
    if w == 0 || !z.len().is_multiple_of(w) {
        return Err(invalid("Invalid height map width"));
    }
    let h = z.len() / w;
    let mut map = Vec::with_capacity(z.len() * 4);
    for y in 0..h {
        let up = if y == 0 { h - 1 } else { y - 1 };
        let down = if y + 1 == h { 0 } else { y + 1 };
        for x in 0..w {
            let left = if x == 0 { w - 1 } else { x - 1 };
            let right = if x + 1 == w { 0 } else { x + 1 };
            let dx = 0.5 * strength * (z[y * w + left] as f64 - z[y * w + right] as f64);
            let dy = 0.5 * strength * (z[down * w + x] as f64 - z[up * w + x] as f64);
            let r = 0.5 / (dx * dx + dy * dy + 1.).sqrt();
            if !(r.is_finite() && r > 0.) {
                return Err(invalid(&format!("Invalid texture channel at {x},{y}")));
            }
            let rgb = [dx, dy, 1.].map(|d| channel((0.5 + r * d) * 255.));
            map.extend([rgb[0], rgb[1], rgb[2], 255]);
        }
    }
    Ok(crate::array(map))
}

static LINEAR: LazyLock<[f32; 256]> = LazyLock::new(|| {
    std::array::from_fn(|i| {
        let x = i as f64 / 255.;
        (if x <= 0.04045 {
            x / 12.92
        } else {
            ((x + 0.055) / 1.055).powf(2.4)
        }) as f32
    })
});

static SRGB: LazyLock<Vec<u8>> = LazyLock::new(|| {
    (0..=65535)
        .map(|i| {
            let x = i as f64 / 65535.;
            channel(
                255. * if x <= 0.0031308 {
                    x * 12.92
                } else {
                    1.055 * x.powf(1. / 2.4) - 0.055
                },
            )
        })
        .collect()
});

fn tag(index: u32) -> [u8; 4] {
    [index as u8, (index >> 8) as u8, 0, 255]
}

// Blending even two valid part IDs can invent a third ID at a translucent edge.
#[cfg_attr(target_arch = "wasm32", export)]
pub fn stamp(mask: Bytes, out: &mut [u8], index: u32) -> Result<()> {
    if mask.len() != out.len() || !out.len().is_multiple_of(4) {
        return Err(invalid(
            "Pick mask must cover the same RGBA pixels as its target",
        ));
    }
    for (source, dst) in mask
        .as_chunks::<4>()
        .0
        .iter()
        .zip(out.as_chunks_mut::<4>().0)
    {
        if source[3] != 0 {
            *dst = tag(index);
        }
    }
    Ok(())
}

/// Sample the source with premultiplied weights. Blend in linear light
/// and leave pixels outside the quad or under fully transparent ink alone.
#[cfg_attr(target_arch = "wasm32", export)]
pub fn imprint(
    source: Bytes,
    out: &mut [u8],
    corners: Numbers,
    area: Indices,
    opacity: f64,
    blend: String,
    index: u32,
) -> Result<()> {
    let Some(&[w, width, left, top]) = area.first_chunk::<4>() else {
        return Err(invalid("Missing image size"));
    };
    let [w, width, left, top] = [w, width, left, top].map(|n| n as usize);
    let valid = |len: usize, stride: usize| {
        stride > 0 && len > 0 && len.is_multiple_of(4) && (len / 4).is_multiple_of(stride)
    };
    if !valid(source.len(), w) || !valid(out.len(), width) {
        return Err(invalid("Image size does not match the RGBA data"));
    }
    let [a, b, c, d, e, f, g, h, i] = Projection::from_corners(&corners)?.inverse();
    let pixels = source.as_chunks::<4>().0;
    let height = pixels.len() / w;
    let linear = &*LINEAR;
    let srgb = &*SRGB;
    let mode = blend.as_str();
    for (j, row) in out.chunks_exact_mut(4 * width).enumerate() {
        let y = (j + top) as f64 + 0.5;
        for (k, dst) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let x = (k + left) as f64 + 0.5;
            let divisor = 1. / (g * x + h * y + i);
            let u = (a * x + b * y + c) * divisor;
            let v = (d * x + e * y + f) * divisor;
            if !(0. ..1.).contains(&u) || !(0. ..1.).contains(&v) {
                continue;
            }
            let sx = (u * w as f64 - 0.5).max(0.);
            let sy = (v * height as f64 - 0.5).max(0.);
            let (ix, iy) = (sx as usize, sy as usize);
            let (fx, fy) = (sx - ix as f64, sy - iy as f64);
            let l = iy * w + ix;
            let r = l + usize::from(ix + 1 < w);
            let step = if iy + 1 < height { w } else { 0 };
            let [a, b, c, d] = [l, r, l + step, r + step].map(|idx| pixels[idx]);
            let p = (1. - fx) * (1. - fy) * a[3] as f64;
            let q = fx * (1. - fy) * b[3] as f64;
            let s = (1. - fx) * fy * c[3] as f64;
            let t = fx * fy * d[3] as f64;
            let sum = p + q + s + t;
            if sum == 0. {
                continue;
            }
            if index != 0 {
                *dst = tag(index);
                continue;
            }
            let alpha = sum * opacity / 255.;
            let behind = (1. - alpha) * dst[3] as f64 / 255.;
            for k in 0..3 {
                let read = |x: u8| linear[x as usize] as f64;
                let mark =
                    (read(a[k]) * p + read(b[k]) * q + read(c[k]) * s + read(d[k]) * t) / sum;
                let bg = read(dst[k]);
                let ink = match mode {
                    "multiply" => mark * bg,
                    "screen" => 1. - (1. - mark) * (1. - bg),
                    _ => mark,
                };
                let color = 65535. * (alpha * ink + behind * bg) / (alpha + behind);
                dst[k] = srgb[color.round() as usize];
            }
            dst[3] = channel(255. * (alpha + behind));
        }
    }
    Ok(())
}
