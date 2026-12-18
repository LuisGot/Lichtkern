//! Coarse-to-fine registration against the first frame, with a predictive
//! warm start and a full-pyramid retry for abrupt motion.
use crate::{Bytes, Numbers, Result, export, invalid, projection::Projection};

mod fit;

#[derive(Clone, Copy)]
struct Image<'a> {
    data: &'a [u8],
    width: usize,
    height: usize,
}

impl Image<'_> {
    fn half<'a>(&self, buf: &'a mut Vec<u8>) -> Image<'a> {
        let (width, height) = (self.width / 2, self.height / 2);
        buf.resize(width * height, 0);
        for (src, dst) in self
            .data
            .chunks_exact(2 * self.width)
            .zip(buf.chunks_exact_mut(width))
        {
            let (top, bottom) = src.split_at(self.width);
            for (x, pixel) in dst.iter_mut().enumerate() {
                let i = 2 * x;
                let sum =
                    top[i] as u16 + top[i + 1] as u16 + bottom[i] as u16 + bottom[i + 1] as u16;
                *pixel = ((sum + 2) >> 2) as u8;
            }
        }
        Image {
            data: buf,
            width,
            height,
        }
    }

    fn inside(&self, x: f64, y: f64) -> bool {
        x >= 1.5 && y >= 1.5 && x < self.width as f64 - 1.5 && y < self.height as f64 - 1.5
    }

    fn sample(&self, x: f64, y: f64) -> (f64, f64, f64) {
        let pixel = |x: f64, y: f64| {
            let (x, y) = (x - 0.5, y - 0.5);
            let (i, j) = (x as usize, y as usize);
            let (u, v) = (x - i as f64, y - j as f64);
            let k = j * self.width + i;
            let row = |i: usize| {
                let a = self.data[i] as f64;
                a + u * (self.data[i + 1] as f64 - a)
            };
            let (a, b) = (row(k), row(k + self.width));
            a + v * (b - a)
        };
        (
            pixel(x, y),
            pixel(x + 1., y) - pixel(x - 1., y),
            pixel(x, y + 1.) - pixel(x, y - 1.),
        )
    }
}

struct Sample {
    u: f64,
    v: f64,
    target: f64,
    du: f64,
    dv: f64,
    cell: usize,
}

struct Reference {
    samples: Vec<Sample>,
    cells: usize,
    factor: f64,
}

impl Reference {
    fn new(image: Image<'_>, m: Projection, shortest: f64, level: usize) -> Self {
        let factor = (1 << level) as f64;
        let side = ((shortest / factor).ceil() as usize).min(if level == 0 { 64 } else { 32 });
        let mut samples = Vec::with_capacity(side * side);
        for j in 0..side {
            for i in 0..side {
                let u = (i as f64 + 0.5) / side as f64;
                let v = (j as f64 + 0.5) / side as f64;
                let [x, y] = m.point(u, v).map(|p| p / factor);
                if x <= 1.5 || y <= 1.5 || !image.inside(x, y) {
                    continue;
                }
                let (target, dx, dy) = image.sample(x, y);
                let m = m.0;
                let iw = 1. / ((1. + m[6] * u + m[7] * v) * factor);
                let (gx, gy) = (0.5 * iw * dx, 0.5 * iw * dy);
                let gz = -(x * gx + y * gy) * factor;
                let du = m[0] * gx + m[3] * gy + m[6] * gz;
                let dv = m[1] * gx + m[4] * gy + m[7] * gz;
                samples.push(Sample {
                    u,
                    v,
                    target,
                    du,
                    dv,
                    cell: 0,
                });
            }
        }
        // About 4x4 samples per lighting patch.
        let n = (((samples.len() as f64).sqrt() / 4.) as usize).max(1);
        for s in &mut samples {
            s.cell = (n as f64 * s.v) as usize * n + (n as f64 * s.u) as usize;
        }
        Self {
            samples,
            cells: n * n,
            factor,
        }
    }
}

#[export]
pub struct Tracker {
    width: usize,
    height: usize,
    initial: [f64; 8],
    shortest: f64,
    last: Projection,
    previous: Option<Projection>,
    buffers: Vec<Vec<u8>>,
    reference: Vec<Reference>,
}

#[export]
pub fn tracker(width: u32, height: u32, quad: Numbers) -> Result<Tracker> {
    let last = Projection::from_corners(&quad)?;
    let positions = quad.as_chunks::<2>().0;
    let shortest = positions
        .iter()
        .enumerate()
        .map(|(i, &[x, y])| {
            let [a, b] = positions[(i + 1) % 4];
            (a - x).hypot(b - y)
        })
        .fold(f64::INFINITY, f64::min);
    if shortest < 16. || width < 16 || height < 16 {
        return Err(invalid("Use a plane at least 16 pixels across"));
    }
    let levels = ((shortest / 16.).log2() as usize).min(4);
    Ok(Tracker {
        width: width as usize,
        height: height as usize,
        initial: quad[..].try_into().unwrap(),
        shortest,
        last,
        previous: None,
        buffers: vec![Vec::new(); levels],
        reference: Vec::new(),
    })
}

#[export]
pub fn observe(tracker: &mut Tracker, data: Bytes) -> Result<Numbers> {
    Ok(crate::array(update(tracker, &data)?.to_vec()))
}

pub(crate) fn update(t: &mut Tracker, data: &[u8]) -> Result<[f64; 8]> {
    if data.len() != t.width * t.height {
        return Err(invalid("Frame does not match the tracking dimensions"));
    }
    let mut image = Image {
        data,
        width: t.width,
        height: t.height,
    };
    let mut images = Vec::with_capacity(t.buffers.len() + 1);
    images.push(image);
    for buf in &mut t.buffers {
        image = image.half(buf);
        images.push(image);
    }
    if t.reference.is_empty() {
        t.reference = images
            .into_iter()
            .enumerate()
            .map(|(i, im)| Reference::new(im, t.last, t.shortest, i))
            .collect();
        return Ok(t.initial);
    }
    let fit = |mut m: Projection, levels: usize| {
        for (reference, &im) in t.reference.iter().zip(&images).take(levels).rev() {
            reference.align(im, &mut m)?;
        }
        Ok::<_, crate::Error>(m)
    };
    let retry = || fit(t.last, images.len());
    let next = if let Some(prev) = t.previous {
        let guess = Projection(std::array::from_fn(|i| 2. * t.last.0[i] - prev.0[i]));
        fit(guess, 3).or_else(|_| retry())?
    } else {
        retry()?
    };
    t.previous = Some(t.last);
    t.last = next;
    let corners = [
        next.point(0., 0.),
        next.point(1., 0.),
        next.point(1., 1.),
        next.point(0., 1.),
    ];
    Ok(corners.as_flattened().try_into().unwrap())
}
