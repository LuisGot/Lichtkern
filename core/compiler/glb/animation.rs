use super::{Buffer, Contents, power};
use crate::compiler::scene::{Part, Scene, Value};
use anyhow::{Context, Result, ensure};
use glam::{Quat, Vec3};
use serde_json::{Value as Json, json};

pub(super) struct Animation<'a> {
    scene: &'a Scene,
    buffer: &'a mut Buffer,
    browser: bool,
    still: bool,
    time_id: Option<usize>,
    channels: Vec<Json>,
    samplers: Vec<Json>,
}

impl<'a> Animation<'a> {
    pub fn new(scene: &'a Scene, buffer: &'a mut Buffer, browser: bool, still: bool) -> Self {
        Self {
            scene,
            buffer,
            browser,
            still,
            time_id: None,
            channels: vec![],
            samplers: vec![],
        }
    }

    pub fn transform(
        &mut self,
        i: usize,
        mut key: impl FnMut(f32) -> Result<(Vec3, Quat, Vec3)>,
    ) -> Result<()> {
        if self.still {
            return Ok(());
        }
        let scene = self.scene;
        let browser = self.browser;
        let meters = scene.meters();
        let Self {
            channels,
            samplers,
            time_id,
            buffer,
            ..
        } = self;
        // A mesh sequence has one short visibility curve per part. Sampling
        // every part for every frame would make both work and file size quadratic.
        if let Some(keys) = scene
            .parts
            .get(i)
            .and_then(|part| part.transform.visibility_steps())
        {
            let end = scene.frames as f32 / scene.settings.fps;
            let mut times = vec![0.];
            let mut values = vec![key(0.)?.2];
            for &[t, _] in keys {
                if t <= 0. || t >= end {
                    continue;
                }
                let scale = key(t)?.2;
                if Some(&scale) != values.last() {
                    // A float rounded up can otherwise hold the old state when
                    // a player seeks to the exact frame in double precision.
                    times.push(t.next_down().max(t * 0.5));
                    values.push(scale);
                }
            }
            times.push(end);
            values.push(key(end)?.2);
            if values.iter().any(|&v| v != values[0]) {
                let input = buffer.push(&times, "SCALAR", 5126);
                buffer.accessors[input]["min"] = json!([0.]);
                buffer.accessors[input]["max"] = json!([end]);
                channels.push(json!({"sampler":samplers.len(),"target":{"node":i,"path":"scale"}}));
                samplers.push(
                    json!({"input":input,"output":buffer.vec3(&values),"interpolation":"STEP"}),
                );
            }
            return Ok(());
        }
        let input = buffer.timeline(scene, time_id)?;
        let (mut positions, mut rotations, mut scales) =
            (Vec::new(), Vec::<Quat>::new(), Vec::new());
        for frame in 0..=scene.frames {
            let (p, mut q, s) = key(frame as f32 / scene.settings.fps)?;
            if let Some(prev) = rotations.last()
                && prev.dot(q) < 0.
            {
                q = -q;
            }
            positions.push(p * meters);
            rotations.push(q);
            scales.push(s);
        }
        let mut channel = |name: &str, output: usize| {
            channels.push(json!({"sampler":samplers.len(),"target":{"node":i,"path":name}}));
            let step = !browser
                && name == "scale"
                && scene.parts.get(i).is_some_and(|p| p.transform.switches());
            samplers.push(json!({"input":input,"output":output,"interpolation":if step{"STEP"}else{"LINEAR"}}));
        };
        if positions.iter().any(|&v| v != positions[0]) {
            channel("translation", buffer.vec3(&positions))
        }
        if rotations.iter().any(|&v| v != rotations[0]) {
            channel("rotation", buffer.push(&rotations, "VEC4", 5126))
        }
        if scales.iter().any(|&v| v != scales[0]) {
            channel("scale", buffer.vec3(&scales))
        }
        Ok(())
    }

    pub fn morphs(&mut self, contents: &Contents<'_>) -> Result<()> {
        let scene = self.scene;
        let Self {
            channels,
            samplers,
            time_id,
            buffer,
            ..
        } = self;
        let Contents {
            nodes: parts,
            models,
            ..
        } = contents;
        for (i, item) in parts.iter().enumerate() {
            let part = item.part;
            let Some(id) = item.mesh else { continue };
            let mesh = &models[id];
            if mesh.targets.is_empty() || matches!(part.transform.morph, Value::Constant(_)) {
                continue;
            }
            let input = time_id.context("Missing morph animation times")?;
            ensure!(
                (scene.frames as usize + 1) * mesh.targets.len() < 100_000_000,
                "Too many shape key samples"
            );
            let weights = (0..=scene.frames)
                .flat_map(|frame| {
                    let phase = part.transform.morph.at(frame as f32 / scene.settings.fps);
                    mesh.weights(phase)
                })
                .collect::<Vec<_>>();
            let output = buffer.push(&weights, "SCALAR", 5126);
            channels.push(json!({"sampler":samplers.len(),"target":{"node":i,"path":"weights"}}));
            samplers.push(json!({"input":input,"output":output,"interpolation":"LINEAR"}));
        }

        Ok(())
    }

    pub fn properties(
        &mut self,
        finishes: Vec<(usize, &Part)>,
        light_count: usize,
        has_camera: bool,
    ) -> Result<bool> {
        if self.still {
            return Ok(false);
        }
        let scene = self.scene;
        let camera = &scene.settings.camera;
        let meters = scene.meters();
        let Self {
            channels,
            samplers,
            time_id,
            buffer,
            ..
        } = self;
        // Property tracks are optional. Viewers without KHR_animation_pointer
        // can still play the node and morph tracks and see the initial finish.
        let before = channels.len();
        let mut property =
            |path: String, value: &Value, factor: f32, alpha: Option<Vec3>| -> Result<()> {
                let Value::Motion { ease, .. } = value else {
                    return Ok(());
                };
                let input = buffer.timeline(scene, time_id)?;
                let samples =
                    (0..=scene.frames).map(|k| value.at(k as f32 / scene.settings.fps) * factor);
                let output = if let Some(rgb) = alpha {
                    buffer.push(
                        &samples.map(|v| rgb.extend(v)).collect::<Vec<_>>(),
                        "VEC4",
                        5126,
                    )
                } else {
                    buffer.push(&samples.collect::<Vec<_>>(), "SCALAR", 5126)
                };
                let interpolation = if matches!(ease, crate::compiler::scene::Ease::Step) {
                    "STEP"
                } else {
                    "LINEAR"
                };
                channels.push(json!({"sampler":samplers.len(),"target":{"path":"pointer",
                "extensions":{"KHR_animation_pointer":{"pointer":path}}}}));
                samplers.push(json!({"input":input,"output":output,"interpolation":interpolation}));
                Ok(())
            };
        for (i, part) in finishes {
            let m = &part.material;
            let pbr = format!("/materials/{i}/pbrMetallicRoughness");
            property(
                format!("{pbr}/baseColorFactor"),
                &m.opacity,
                1.,
                Some(part.color),
            )?;
            if !m.unlit {
                property(format!("{pbr}/metallicFactor"), &m.metallic, 1., None)?;
                property(format!("{pbr}/roughnessFactor"), &m.roughness, 1., None)?;
                property(
                    format!(
                        "/materials/{i}/extensions/KHR_materials_emissive_strength/emissiveStrength"
                    ),
                    &m.emission,
                    1.,
                    None,
                )?;
            }
        }
        let offset = light_count - scene.lights.len();
        for (index, light) in scene.lights.iter().enumerate() {
            // Scaling a parent to zero hides geometry but does not extinguish
            // a glTF light. Bake visibility into its intensity track as well.
            let intensity = if light.ancestors(&scene.parts).any(|p| p.switches()) {
                &Value::Motion {
                    keys: (0..=scene.frames)
                        .map(|k| {
                            let t = k as f32 / scene.settings.fps;
                            [t, power(scene, light, t)]
                        })
                        .collect(),
                    ease: crate::compiler::scene::Ease::Step,
                }
            } else {
                &light.power
            };
            if matches!(intensity, Value::Motion { .. }) {
                property(
                    format!(
                        "/extensions/KHR_lights_punctual/lights/{}/intensity",
                        offset + index
                    ),
                    intensity,
                    meters * meters,
                    None,
                )?;
            }
        }
        if has_camera && camera.zooms() {
            if let Some(height) = &camera.ortho {
                let [width, height_px] = scene.settings.size;
                property(
                    "/cameras/0/orthographic/xmag".into(),
                    height,
                    0.5 * meters * width as f32 / height_px as f32,
                    None,
                )?;
                property(
                    "/cameras/0/orthographic/ymag".into(),
                    height,
                    0.5 * meters,
                    None,
                )?;
            } else {
                property(
                    "/cameras/0/perspective/yfov".into(),
                    &camera.fov,
                    1_f32.to_radians(),
                    None,
                )?;
            }
        }

        Ok(channels.len() > before)
    }

    pub fn finish(self, root: &mut Json) {
        if !self.channels.is_empty() {
            root["animations"] =
                json!([{"name":"Motion","channels":self.channels,"samplers":self.samplers}]);
        }
    }
}
