//! Read FFmpeg's grayscale frames into one buffer on a libuv worker.
//! The caller only receives the resulting corner coordinates.
use crate::{
    Numbers, Result, export, invalid,
    tracking::{self, Tracker},
};
use napi::{Env, Task, bindgen_prelude::AsyncTask};
use std::{
    io::Read,
    process::{Command, Stdio},
};

pub struct Track {
    tracker: Tracker,
    source: String,
    fps: f64,
    pixels: usize,
}

#[export]
pub fn track(
    source: String,
    width: u32,
    height: u32,
    fps: f64,
    quad: Numbers,
) -> Result<AsyncTask<Track>> {
    let tracker = tracking::tracker(width, height, quad)?;
    Ok(AsyncTask::new(Track {
        tracker,
        source,
        fps,
        pixels: width as usize * height as usize,
    }))
}

impl Track {
    fn frames(&mut self, mut stream: impl Read) -> Result<Vec<[f64; 8]>> {
        let mut frame = vec![0; self.pixels];
        let mut result = Vec::new();
        loop {
            let count = stream.read(&mut frame)?;
            if count == 0 {
                break;
            }
            stream.read_exact(&mut frame[count..])?;
            let quad = tracking::update(&mut self.tracker, &frame).map_err(|error| {
                invalid(&format!(
                    "Tracking frame {} failed. {}",
                    result.len(),
                    error.reason
                ))
            })?;
            result.push(quad)
        }
        Ok(result)
    }
}

impl Task for Track {
    type Output = Vec<[f64; 8]>;
    type JsValue = Numbers;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut child = Command::new("ffmpeg")
            .args([
                "-nostdin",
                "-v",
                "error",
                "-i",
                &self.source,
                "-vf",
                &format!("fps=fps={}:round=up", self.fps),
                "-f",
                "rawvideo",
                "-pix_fmt",
                "gray",
                "pipe:1",
            ])
            .stdout(Stdio::piped())
            .spawn()?;
        let frames = self.frames(child.stdout.take().unwrap());
        if frames.is_err() {
            let _ = child.kill();
        }
        let status = child.wait()?;
        let frames = frames?;
        if frames.is_empty() || !status.success() {
            return Err(invalid("Cannot decode the video"));
        }
        Ok(frames)
    }

    fn resolve(&mut self, _env: Env, frames: Self::Output) -> Result<Numbers> {
        Ok(frames.into_flattened().into())
    }
}
