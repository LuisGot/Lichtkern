//! Analyze a Skia or Blender object-index pass in place. The selected pixel
//! must belong to the part even if its center falls into a hole.
use super::{Output, Result, export, invalid};
use crate::compiler::id_rgb;

#[export(object, object_from_js = false)]
pub struct Region {
    pub index: u32,
    pub id_rgb: [u8; 3],
    pub area: u32,
    pub pixels: [u32; 4],
    pub at: [u32; 2],
}

#[export]
pub fn mask(data: Output<'_, u8>, width: u32, count: u32) -> Result<Vec<Region>> {
    let stride = width as usize * 4;
    if width == 0 || !data.len().is_multiple_of(stride) || data.len() / 4 > u32::MAX as usize {
        return Err(invalid("Invalid mask width or RGBA length"));
    }
    if count > u16::MAX as u32 {
        return Err(invalid("Isolate a branch to render this ID mask"));
    }
    let mut parts: Vec<_> = (0..count)
        .map(|index| Region {
            index,
            id_rgb: id_rgb(index as usize),
            area: 0,
            pixels: [width, u32::MAX, 0, 0],
            at: [0, 0],
        })
        .collect();
    let index = |p: &[u8; 4]| (u16::from_le_bytes([p[0], p[1]]) as usize).wrapping_sub(1);
    for (row, y) in data.chunks_exact_mut(stride).zip(0_u32..) {
        for (p, x) in row.as_chunks_mut::<4>().0.iter_mut().zip(0_u32..) {
            if let Some(part) = parts.get_mut(index(p)).filter(|_| p[3] >= 128) {
                let [l, t, r, b] = part.pixels;
                part.pixels = [l.min(x), t.min(y), r.max(x + 1), b.max(y + 1)];
                part.area += 1;
            } else {
                *p = [0; 4];
            }
        }
    }
    let mut nearest = vec![u64::MAX; parts.len()];
    for (row, y) in data.chunks_exact_mut(stride).zip(0_u32..) {
        for (p, x) in row.as_chunks_mut::<4>().0.iter_mut().zip(0_u32..) {
            if p[3] == 0 {
                continue;
            }
            let i = index(p);
            let part = &mut parts[i];
            let [l, t, r, b] = part.pixels;
            let dx = (x - l).abs_diff(r - x - 1);
            let dy = (y - t).abs_diff(b - y - 1);
            let d = u64::from(dx).pow(2) + u64::from(dy).pow(2);
            if d < nearest[i] {
                nearest[i] = d;
                part.at = [x, y];
            }
            let [r, g, b] = part.id_rgb;
            *p = [r, g, b, 255];
        }
    }
    parts.retain(|p| p.area > 0);
    Ok(parts)
}
