//! Compare decoded color samples, independently of PNG metadata and display profiles.
use anyhow::{Result, ensure};
use image::Rgba;
use serde::Deserialize;
use serde_json::json;
use std::path::PathBuf;

#[derive(Deserialize)]
struct Pair {
    before: PathBuf,
    after: PathBuf,
    output: Option<PathBuf>,
    tolerance: u8,
}

pub fn compare(input: &str) -> Result<serde_json::Value> {
    let Pair {
        before,
        after,
        output,
        tolerance,
    } = serde_json::from_str(input)?;
    let a = image::open(before)?;
    let b = image::open(after)?;
    ensure!(
        a.color().bits_per_pixel() / u16::from(a.color().channel_count()) == 8
            && b.color().bits_per_pixel() / u16::from(b.color().channel_count()) == 8,
        "Compare two 8-bit images"
    );
    let a = a.into_rgba8();
    let mut b = b.into_rgba8();
    ensure!(a.dimensions() == b.dimensions(), "Images differ in size");
    let (w, h) = a.dimensions();
    let (mut left, mut top, mut right, mut bottom) = (w, h, 0, 0);
    let mut max_delta = 0;
    let mut changed = 0_u64;
    let mut peak = None;
    for ((x, y, new), old) in b.enumerate_pixels_mut().zip(a.pixels()) {
        let d = std::iter::zip(new.0, old.0)
            .map(|(x, y)| x.abs_diff(y))
            .max()
            .unwrap();
        if d > max_delta {
            max_delta = d;
            peak = Some([x, y]);
        }
        if d > tolerance {
            changed += 1;
            left = left.min(x);
            top = top.min(y);
            right = right.max(x);
            bottom = bottom.max(y);
        }
        if output.is_some() {
            let luma = ((u16::from(new[0]) + 2 * u16::from(new[1]) + u16::from(new[2])) / 12) as u8;
            *new = if d > tolerance {
                Rgba([255, 64 + d / 2, 36, 255])
            } else {
                Rgba([luma, luma, luma, 255])
            };
        }
    }
    if let Some(path) = output {
        b.save_with_format(path, image::ImageFormat::Png)?;
    }
    let bounds = (changed > 0).then(|| [left, top, right - left + 1, bottom - top + 1]);
    Ok(json!({"size":[w,h],"changed":changed,"bounds":bounds,
        "maxDelta":max_delta,"peak":peak,"tolerance":tolerance}))
}
