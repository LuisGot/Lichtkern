use crate::compiler::scene::Scene;
use anyhow::{Context, Result, ensure};
use base64::{Engine, prelude::BASE64_STANDARD};
use serde::Deserialize;
use std::{io::Cursor, path::PathBuf, process::Command};

#[derive(Clone, serde::Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum Map {
    Index(usize),
    Pixels {
        rgba: String,
        width: u32,
        height: u32,
        opaque: bool,
    },
    Image(PathBuf),
    Rgb {
        rgb: PathBuf,
    },
    Linear {
        data: PathBuf,
    },
    Inline {
        png: String,
    },
    Video(Clip),
}

#[derive(Clone, serde::Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Clip {
    src: PathBuf,
    #[serde(default)]
    at: f32,
    #[serde(default)]
    offset: f32,
    duration: Option<f32>,
}

impl Clip {
    fn image(&self, time: f32) -> Result<Option<Vec<u8>>> {
        let t = time - self.at;
        if t < -0.000001 || self.duration.is_some_and(|d| t >= d - 0.000001) {
            return Ok(None);
        }
        let output = Command::new("ffmpeg")
            .args(["-v", "error", "-nostdin", "-ss"])
            .arg((self.offset + t.max(0.)).to_string())
            .arg("-i")
            .arg(&self.src)
            .args([
                "-frames:v",
                "1",
                "-c:v",
                "png",
                "-f",
                "image2pipe",
                "pipe:1",
            ])
            .output()
            .context("Install FFmpeg for video sources")?;
        ensure!(
            output.status.success(),
            "Cannot read {}: {}",
            self.src.display(),
            String::from_utf8_lossy(&output.stderr)
        );
        Ok((!output.stdout.is_empty()).then_some(output.stdout))
    }
}

impl Map {
    pub fn active(&self, time: f32) -> bool {
        match self {
            Self::Video(clip) => {
                time >= clip.at && clip.duration.is_none_or(|d| time < clip.at + d)
            }
            _ => true,
        }
    }

    pub fn pixels(&self, time: f32) -> Result<Option<image::RgbaImage>> {
        let image = match self {
            Self::Index(_) => anyhow::bail!("Unresolved texture"),
            Self::Pixels {
                rgba,
                width,
                height,
                ..
            } => {
                return Ok(Some(
                    image::RgbaImage::from_raw(*width, *height, BASE64_STANDARD.decode(rgba)?)
                        .context("Invalid bitmap dimensions")?,
                ));
            }
            Self::Image(path) | Self::Rgb { rgb: path } | Self::Linear { data: path } => {
                image::open(path)?
            }
            Self::Inline { png } => image::load_from_memory(&BASE64_STANDARD.decode(png)?)?,
            Self::Video(clip) => {
                let Some(bytes) = clip.image(time)? else {
                    return Ok(None);
                };
                image::load_from_memory(&bytes)?
            }
        };
        Ok(Some(image.into_rgba8()))
    }

    pub fn has_alpha(&self) -> bool {
        !matches!(
            self,
            Self::Linear { .. } | Self::Rgb { .. } | Self::Pixels { opaque: true, .. }
        )
    }

    pub fn register(self, scene: &mut Scene) -> Result<usize> {
        use image::ImageDecoder;
        if let Self::Index(i) = self {
            ensure!(i < scene.maps.len(), "Unknown texture");
            return Ok(i + 1);
        }
        if let Some(i) = scene.maps.iter().position(|v| match (v, &self) {
            (Self::Rgb { rgb }, Self::Image(path)) => rgb == path,
            _ => v == &self,
        }) {
            return Ok(i + 1);
        }
        let source = match &self {
            Self::Video(clip) => {
                ensure!(
                    clip.offset >= 0. && clip.duration.is_none_or(|d| d > 0.),
                    "Invalid video offset or duration"
                );
                ensure!(clip.src.is_file(), "Cannot find {}", clip.src.display());
                self
            }
            Self::Inline { .. } | Self::Index(_) | Self::Pixels { .. } => self,
            Self::Image(path) | Self::Rgb { rgb: path } | Self::Linear { data: path } => {
                ensure!(path.is_file(), "Cannot find {}", path.display());
                if matches!(self, Self::Image(_))
                    && !image::ImageReader::open(path)?
                        .with_guessed_format()?
                        .into_decoder()?
                        .color_type()
                        .has_alpha()
                {
                    Self::Rgb { rgb: path.clone() }
                } else {
                    self
                }
            }
        };
        scene.maps.push(source);
        Ok(scene.maps.len())
    }

    pub fn embed(&self, time: Option<f32>) -> Result<(&'static str, Vec<u8>)> {
        let bytes = match self {
            Self::Index(_) => anyhow::bail!("Unresolved texture"),
            Self::Pixels { .. } => {
                let mut bytes = Cursor::new(Vec::new());
                self.pixels(0.)?
                    .unwrap()
                    .write_to(&mut bytes, image::ImageFormat::Png)?;
                bytes.into_inner()
            }
            Self::Image(path) | Self::Rgb { rgb: path } | Self::Linear { data: path } => {
                let input = std::fs::read(path)?;
                if image::guess_format(&input)? == image::ImageFormat::Jpeg {
                    return Ok(("image/jpeg", input));
                }
                let mut bytes = Cursor::new(Vec::new());
                image::load_from_memory(&input)?.write_to(&mut bytes, image::ImageFormat::Png)?;
                bytes.into_inner()
            }
            Self::Video(clip) => clip
                .image(time.unwrap_or(clip.at))?
                .context("Inactive texture")?,
            Self::Inline { png } => BASE64_STANDARD.decode(png)?,
        };
        Ok(("image/png", bytes))
    }
}
