//! Compile a sampled scene into a GLB or inspect it without starting a renderer.
mod camera;
mod diff;
mod glb;
mod inspect;
mod media;
mod mesh;
mod optimize;
mod outline;
mod scene;

use anyhow::{Context, Result, bail, ensure};
pub(crate) use inspect::id_rgb;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct Request {
    frame: u32,
    #[serde(default)]
    freeze: bool,
    #[serde(default)]
    stage: glb::Stage,
    optimize: Option<optimize::Policy>,
    #[serde(rename = "maxSize")]
    max_size: Option<u64>,
    pick: Option<[u32; 2]>,
    find: Option<String>,
    view: Option<camera::View>,
    size: Option<[u32; 2]>,
    output: Option<std::path::PathBuf>,
}

#[derive(Deserialize)]
struct Input {
    scene: scene::Model,
    #[serde(flatten)]
    request: Request,
}

pub fn run(command: &str, input: &str) -> Result<Value> {
    if command == "diff" {
        return diff::compare(input);
    }
    let Input { scene, request } = serde_json::from_str(input)?;
    let mut scene = scene.compile()?;
    let mut report = optimize::Report {
        bound_meters: Some(0.),
        ..Default::default()
    };
    let mut result = match command {
        "inspect" => {
            ensure!(
                request.frame < scene.frames,
                "Frame outside 0:{}",
                scene.frames
            );
            if let Some(policy) = request.optimize {
                if policy.goal == glb::Goal::Size
                    && policy.fidelity == optimize::Fidelity::Perceptual
                {
                    glb::prepare(&mut scene, None, Some(policy), &mut report, request.stage)?;
                } else {
                    scene.optimize_geometry(policy, &mut report, None)?;
                }
            }
            scene.inspect(&request)?
        }
        "export" => {
            let path = request.output.as_deref().context("Missing output path")?;
            let dir = path.parent().context("Missing output directory")?;
            std::fs::create_dir_all(dir)?;
            let tmp = tempfile::NamedTempFile::new_in(dir)?;
            let mut result = glb::write(
                scene,
                tmp.path(),
                request.freeze.then_some(request.frame),
                request.optimize,
                &mut report,
                request.stage,
            )?;
            let bytes = tmp.as_file().metadata()?.len();
            if let Some(limit) = request.max_size
                && bytes > limit
            {
                bail!("Output needs {bytes} bytes, above maxSize of {limit} bytes");
            }
            result["bytes"] = bytes.into();
            tmp.persist(path)?;
            result["output"] = serde_json::json!(path);
            result
        }
        _ => bail!("Expected export or inspect"),
    };
    if let Some(policy) = request.optimize {
        let mut stats = serde_json::to_value(report)?;
        stats["goal"] = serde_json::to_value(policy.goal)?;
        stats["fidelity"] = serde_json::to_value(policy.fidelity)?;
        result["optimization"] = stats;
    }
    Ok(result)
}
