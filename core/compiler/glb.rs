mod animation;
mod geometry;
mod materials;
mod tangent;

use animation::Animation;
use materials::{Palette, animated_finish};

use crate::compiler::{
    mesh::Mesh,
    optimize::{Policy, Report},
    scene::{Light, Part, Scene, Sun, Value, rgb},
};
use anyhow::{Result, ensure};
use bytemuck::{Pod, cast_slice};
use glam::{Quat, Vec3};
use serde_json::{Value as Json, json};
use std::borrow::Cow;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hasher};

#[derive(Clone, Copy, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    #[default]
    Model,
    Blender,
    Babylon,
}

#[derive(Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Goal {
    Auto,
    Size,
    Realtime,
    Export,
}

#[derive(Default)]
struct Buffer {
    shared: Option<HashMap<u64, usize>>,
    data: Vec<u8>,
    views: Vec<Json>,
    accessors: Vec<Json>,
}

impl Buffer {
    fn push<T: Pod>(&mut self, values: &[T], kind: &str, component: u32) -> usize {
        let id = self.accessors.len();
        let view = self.views.len();
        let data = cast_slice(values);
        // Preserve independent accessors, including animation target paths.
        // Never use a hash alone to claim that two streams are identical.
        let mut offset = self.data.len();
        if let Some(shared) = &mut self.shared {
            let mut hash = DefaultHasher::new();
            hash.write(data);
            let prev = *shared.entry(hash.finish()).or_insert(offset);
            if self.data.get(prev..prev + data.len()) == Some(data) {
                offset = prev;
            }
        }
        self.views
            .push(json!({"buffer":0, "byteOffset":offset, "byteLength":data.len()}));
        if offset == self.data.len() {
            self.data.extend_from_slice(data);
            self.data.resize(self.data.len().next_multiple_of(4), 0);
        }
        self.accessors.push(
            json!({"bufferView":view,"count":values.len(),"componentType":component,"type":kind}),
        );
        id
    }

    fn indices(&mut self, values: &[u32], count: usize, goal: Option<Goal>) -> usize {
        // The largest value of each component type is reserved for primitive restart.
        match goal {
            Some(Goal::Size) if count <= u8::MAX as usize => self.push(
                &values.iter().map(|&i| i as u8).collect::<Vec<_>>(),
                "SCALAR",
                5121,
            ),
            Some(Goal::Auto | Goal::Size | Goal::Realtime) if count <= u16::MAX as usize => self
                .push(
                    &values.iter().map(|&i| i as u16).collect::<Vec<_>>(),
                    "SCALAR",
                    5123,
                ),
            _ => self.push(values, "SCALAR", 5125),
        }
    }

    // Keep a vertex's attributes together for real-time consumption. Morph deltas
    // use their own streams so a player can update each one independently.
    fn interleave(
        &mut self,
        positions: &[Vec3],
        normals: &[Vec3],
        uv: &[glam::Vec2],
        basis: Option<&tangent::Basis>,
    ) -> usize {
        let start = self.data.len();
        let stride = 24 + if uv.is_empty() { 0 } else { 8 } + if basis.is_some() { 16 } else { 0 };
        let count = positions.len();
        let view = self.views.len();
        self.views.push(
            json!({"buffer":0,"byteOffset":start,"byteStride":stride,"byteLength":stride*count}),
        );
        self.data.reserve(count * stride);
        for i in 0..count {
            self.data
                .extend_from_slice(bytemuck::bytes_of(&positions[i]));
            self.data.extend_from_slice(bytemuck::bytes_of(&normals[i]));
            if !uv.is_empty() {
                self.data.extend_from_slice(bytemuck::bytes_of(&uv[i]));
            }
            if let Some(b) = basis {
                self.data
                    .extend_from_slice(bytemuck::bytes_of(&b.tangents[i]));
            }
        }
        view
    }

    fn attribute<T: Pod>(
        &mut self,
        values: &[T],
        kind: &str,
        shared: Option<usize>,
        offset: usize,
    ) -> usize {
        let Some(view) = shared else {
            return self.push(values, kind, 5126);
        };
        let id = self.accessors.len();
        self.accessors.push(json!({"bufferView":view,"byteOffset":offset,"componentType":5126,"type":kind,"count":values.len()}));
        id
    }

    fn timeline(&mut self, scene: &Scene, id: &mut Option<usize>) -> Result<usize> {
        ensure!(scene.frames < 10_000_000, "Animation is too long to sample");
        Ok(*id.get_or_insert_with(|| {
            let times = (0..=scene.frames)
                .map(|k| k as f32 / scene.settings.fps)
                .collect::<Vec<_>>();
            let id = self.push(&times, "SCALAR", 5126);
            self.accessors[id]["min"] = json!([0.]);
            self.accessors[id]["max"] = json!([times.last()]);
            id
        }))
    }

    fn vec3(&mut self, values: &[Vec3]) -> usize {
        self.push(values, "VEC3", 5126)
    }
}

fn warnings(scene: &Scene, still: bool) -> Vec<&'static str> {
    let mut notes = Vec::new();
    if scene
        .maps
        .iter()
        .any(|m| matches!(m, crate::compiler::media::Map::Video(_)))
    {
        notes.push("Video textures export as a single frame.");
    }
    if scene.has_blend_modes {
        notes.push("Surface blend modes apply only when compositing in 2D.");
    }
    if !still && scene.parts.iter().any(|p| animated_finish(&p.material)) {
        notes.push("Animated material values need KHR_animation_pointer support.");
    }
    if !still
        && scene.lights.iter().any(|l| {
            matches!(l.power, Value::Motion { .. })
                || l.ancestors(&scene.parts).any(|p| p.switches())
        })
    {
        notes.push("Animated light power needs KHR_animation_pointer support.");
    }
    if !still && scene.settings.camera.zooms() {
        notes.push("Animated camera projection needs KHR_animation_pointer support.");
    }
    notes
}

// Drop inactive branches, keep local transforms and bake the selected surface.
// Reuse a mesh for instances at the same morph phase.
struct Node<'a> {
    part: &'a Part,
    parent: Option<usize>,
    mesh: Option<usize>,
}

struct Contents<'a> {
    nodes: Vec<Node<'a>>,
    models: Vec<Cow<'a, Mesh>>,
}

fn selection(scene: &Scene, still: Option<f32>) -> Result<Vec<Option<usize>>> {
    let Some(time) = still else {
        return Ok((0..scene.parts.len()).map(Some).collect());
    };
    let mut included = vec![None; scene.parts.len()];
    let mut next = 0;
    'parts: for (i, part) in scene.parts.iter().enumerate() {
        if !part.transform.shown(time) || part.material.opacity.at(time) == 0. {
            continue;
        }
        if part.parent.is_some_and(|p| included[p].is_none()) {
            continue;
        }
        for id in [part.map, part.normal_map, part.orm_map] {
            if id > 0 && !scene.maps[id - 1].active(time) {
                continue 'parts;
            }
        }
        included[i] = Some(next);
        next += 1;
    }
    Ok(included)
}

// A snapshot remaps parents and posed meshes without changing the live scene.
fn contents<'a>(
    scene: &'a Scene,
    still: Option<f32>,
    included: &[Option<usize>],
) -> Result<Contents<'a>> {
    let mut nodes = Vec::with_capacity(scene.parts.len());
    let mut models = vec![];
    let mut seen = HashMap::new();
    for (i, part) in scene.parts.iter().enumerate() {
        if included[i].is_none() {
            continue;
        }
        let mut node = Node {
            part,
            parent: part.parent.and_then(|p| included[p]),
            mesh: part.mesh,
        };
        if let (Some(time), Some(id)) = (still, part.mesh) {
            let mesh = &scene.meshes[id];
            let phase = part.transform.morph.at(time);
            let dst = seen.entry((id, phase.to_bits())).or_insert_with(|| {
                let pose = if mesh.targets.is_empty() {
                    Cow::Borrowed(mesh)
                } else {
                    Cow::Owned(Mesh {
                        vertices: mesh.at(phase).into_owned(),
                        indices: mesh.indices.clone(),
                        min: mesh.min,
                        max: mesh.max,
                        authored_uv: mesh.authored_uv,
                        ..Default::default()
                    })
                };
                models.push(pose);
                models.len() - 1
            });
            node.mesh = Some(*dst);
        }
        nodes.push(node);
    }
    if still.is_none() {
        models = scene.meshes.iter().map(Cow::Borrowed).collect();
    }
    ensure!(!models.is_empty(), "No visible meshes at this frame");
    Ok(Contents { nodes, models })
}

struct Document {
    root: Json,
    buffer: Buffer,
}

pub fn write(
    mut scene: Scene,
    path: &std::path::Path,
    frame: Option<u32>,
    policy: Option<Policy>,
    report: &mut Report,
    stage: Stage,
) -> Result<Json> {
    if let Some(frame) = frame {
        ensure!(frame < scene.frames, "Frame outside 0:{}", scene.frames);
    }
    let still = frame.map(|f| f as f32 / scene.settings.fps);
    let packed = prepare(&mut scene, still, policy, report, stage)?;
    let mut file = std::io::BufWriter::new(std::fs::File::create(path)?);
    packed.write_to(&mut file)?;
    std::io::Write::flush(&mut file)?;
    Ok(
        json!({"meshes":packed.meshes,"warnings":warnings(&scene,still.is_some()),
        "size":scene.settings.size,"fps":scene.settings.fps,
        "frames":if still.is_some(){1}else{scene.frames}}),
    )
}

pub(super) fn prepare(
    scene: &mut Scene,
    still: Option<f32>,
    policy: Option<Policy>,
    report: &mut Report,
    stage: Stage,
) -> Result<Packed> {
    let included = selection(scene, still)?;
    let mut originals = Vec::new();
    if let Some(policy) = policy {
        // A frozen export counts each visible pose once. Texture scenes are
        // rendered into images and are not part of the delivered model.
        let poses = still.map(|time| {
            let mut seen = std::collections::HashSet::new();
            let mut counts = vec![0; scene.meshes.len()];
            for (part, selected) in scene.parts.iter().zip(&included) {
                if selected.is_some()
                    && let Some(id) = part.mesh
                    && seen.insert((id, part.transform.morph.at(time).to_bits()))
                {
                    counts[id] += 1;
                }
            }
            counts
        });
        originals = scene.optimize_geometry(policy, report, poses.as_deref())?;
    }
    let goal = policy.map(|p| p.goal);
    let (doc, maps) = document(scene, still, goal, &included, stage)?;
    let textures = maps
        .into_iter()
        .map(|id| scene.maps[id].embed(still))
        .collect::<Result<Vec<_>>>()?;
    let mut packed = doc.pack(&textures)?;

    // A reduced mesh can lose a shared index or attribute stream. Compare
    // both layouts with their actual offsets, then append the common textures once.
    if !originals.is_empty() {
        let mut swap = |scene: &mut Scene| {
            for (id, indices) in &mut originals {
                std::mem::swap(&mut scene.meshes[*id].indices, indices);
            }
        };
        swap(scene);
        let exact = document(scene, still, goal, &included, stage)?
            .0
            .pack(&textures)?;
        if exact.len() <= packed.len() {
            packed = exact;
            *report = Report {
                triangles: report.triangles_before,
                triangles_before: report.triangles_before,
                bound_meters: Some(0.),
                ..Default::default()
            };
        } else {
            swap(scene);
        }
    }
    packed.data.reserve_exact(
        textures
            .iter()
            .map(|(_, b)| b.len().next_multiple_of(4))
            .sum(),
    );
    for (_, bytes) in textures {
        packed.data.extend_from_slice(&bytes);
        packed.data.resize(packed.data.len().next_multiple_of(4), 0);
    }
    Ok(packed)
}

fn document(
    scene: &Scene,
    still: Option<f32>,
    goal: Option<Goal>,
    selected: &[Option<usize>],
    target: Stage,
) -> Result<(Document, Vec<usize>)> {
    let stage = target != Stage::Model;
    let browser = target == Stage::Babylon;
    let entries = contents(scene, still, selected)?;
    let time = still.unwrap_or(0.);
    let meters = scene.meters();
    let mut buffer = Buffer {
        shared: (goal == Some(Goal::Size)).then(HashMap::new),
        ..Default::default()
    };

    let geometry = entries.geometry(&mut buffer, meters, stage, goal)?;
    let mut graph = Graph::default();
    let mut meshes = vec![];
    let mut mesh_ids = HashMap::new();
    let mut palette = Palette::new(scene, still);
    let mut animation = Animation::new(scene, &mut buffer, browser, still.is_some());
    for (i, item) in entries.nodes.iter().enumerate() {
        let part = item.part;
        let name = part.path.rsplit('/').next().unwrap();
        let pose = |t| {
            let (p, q, s) = part.transform.trs(t);
            (
                p,
                q,
                if browser || part.transform.shown(t) {
                    s
                } else {
                    Vec3::ZERO
                },
            )
        };
        let (p, q, s) = pose(time);
        let mut node = json!({"name":name,"translation":p*meters,"rotation":q,"scale":s});
        if stage {
            node["extras"] = json!({"lichtkernPath":part.path});
            // A controller can reveal an initially hidden node. Keep its actual
            // scale and switch the whole branch independently in the browser.
            if browser
                && still.is_none()
                && let Some(v) = &part.transform.visible
            {
                node["extras"]["lichtkernVisible"] = v.playback();
            }
        }
        if let Some(id) = item.mesh {
            let mat = palette.bind(part, &entries.models[id])?;
            let mesh = mesh_ids.entry((id, mat)).or_insert_with(|| {
                let mut primitive = geometry[id].clone();
                primitive["material"] = json!(mat);
                meshes.push(json!({"primitives":[primitive],"name":name}));
                meshes.len() - 1
            });
            node["mesh"] = json!(mesh);
            if stage {
                node["extras"]["lichtkernMesh"] = json!(mesh);
            }
            if !entries.models[id].targets.is_empty() {
                node["weights"] = json!(entries.models[id].weights(part.transform.morph.at(time)));
            }
        }
        graph.push(item.parent, node);

        if part.transform.animated() {
            animation.transform(i, |t| Ok(pose(t)))?;
        }
    }

    let cameras = graph.camera(scene, time, stage, &mut animation)?;
    let lights = graph.lights(scene, time, stage, selected, &mut animation)?;
    let Graph { nodes, roots } = graph;
    let Palette {
        materials,
        finishes,
        used_maps,
        ..
    } = palette;
    animation.morphs(&entries)?;
    let pointers = animation.properties(finishes, lights.len(), !cameras.is_empty())?;
    let mut root = json!({
        "asset":{"version":"2.0","generator":"Lichtkern"},
        "scene":0, "scenes":[{"nodes":roots}], "nodes":nodes, "meshes":meshes, "materials":materials
    });
    if !cameras.is_empty() {
        root["cameras"] = json!(cameras);
    }
    let mut used: std::collections::BTreeSet<&str> = materials
        .iter()
        .filter_map(|m| m["extensions"].as_object())
        .flat_map(|ext| ext.keys().map(String::as_str))
        .collect();
    if pointers {
        used.insert("KHR_animation_pointer");
    }
    if !lights.is_empty() {
        used.insert("KHR_lights_punctual");
        root["extensions"] = json!({"KHR_lights_punctual":{"lights":lights}});
    }
    if !used.is_empty() {
        root["extensionsUsed"] = json!(used);
    }
    animation.finish(&mut root);
    Ok((Document { root, buffer }, used_maps))
}

fn power(scene: &Scene, light: &Light, t: f32) -> f32 {
    if light.ancestors(&scene.parts).all(|p| p.shown(t)) {
        light.power.at(t)
    } else {
        0.
    }
}

#[derive(Default)]
struct Graph {
    nodes: Vec<Json>,
    roots: Vec<usize>,
}
impl Graph {
    fn push(&mut self, parent: Option<usize>, node: Json) {
        let Self { nodes, roots } = self;
        let id = nodes.len();
        if let Some(parent) = parent {
            let children = &mut nodes[parent]["children"];
            if children.is_null() {
                *children = json!([])
            }
            children.as_array_mut().unwrap().push(json!(id));
        } else {
            roots.push(id)
        }

        nodes.push(node)
    }
    fn camera(
        &mut self,
        scene: &Scene,
        time: f32,
        stage: bool,
        animation: &mut Animation<'_>,
    ) -> Result<Vec<Json>> {
        let bounds = scene.envelope();
        let meters = scene.meters();
        let camera = &scene.settings.camera;
        let physical =
            stage || camera.focus.is_some() || !matches!(camera.aperture, Value::Constant(0.));
        let mut cameras = vec![];
        if (stage || !scene.settings.flat)
            && (stage
                || physical
                || camera.from.is_some()
                || camera.to.is_some()
                || camera.ortho.is_some()
                || !matches!(camera.fov, Value::Constant(32.)))
        {
            let size = scene.settings.size;
            let frame = scene.frame(bounds, size, time)?;
            let aspect = frame.viewport.x / frame.viewport.y;
            let i = self.nodes.len();
            self.push(
                None,
                json!({"name":"Camera","camera":0,
            "translation":frame.eye.truncate()*meters,"rotation":frame.orientation()}),
            );
            let near = frame.viewport.z * meters;
            let mut far = frame.viewport.w;
            let mut lens = vec![];
            let distance = |v: &crate::compiler::camera::Frame| {
                v.eye.truncate().distance(v.focus.truncate()) * meters
            };
            if camera
                .pose()
                .chain(camera.focus.iter())
                .chain([&camera.aperture])
                .any(|v| matches!(v, Value::Motion { .. }))
            {
                animation.transform(i, |t| {
                    let frame = scene.frame(bounds, size, t)?;
                    far = far.max(frame.viewport.w);
                    if physical {
                        lens.push([
                            frame.lens.x * meters,
                            frame.lens.y * meters,
                            distance(&frame),
                        ]);
                    }
                    Ok((frame.eye.truncate(), frame.orientation(), Vec3::ONE))
                })?;
            }
            if let Some(height) = &camera.ortho {
                let half = height.at(time) * meters * 0.5;
                cameras.push(
                    json!({"name":"Camera","type":"orthographic","orthographic":{
                "xmag":half*aspect,"ymag":half,"znear":near,"zfar":far*meters}}),
                );
            } else {
                cameras.push(json!({"name":"Camera","type":"perspective","perspective":{
                "aspectRatio":aspect,"yfov":camera.fov.at(time).to_radians(),"znear":near}}));
                if physical {
                    // Core glTF carries projection, but no focus distance or pupil diameter.
                    let samples = |axis: usize| {
                        let first = if axis == 2 {
                            distance(&frame)
                        } else {
                            frame.lens[axis] * meters
                        };
                        if lens.iter().all(|l| l[axis] == first) {
                            json!(first)
                        } else {
                            json!(lens.iter().map(|l| l[axis]).collect::<Vec<_>>())
                        }
                    };
                    cameras[0]["extras"] = json!({"lichtkern":{
                        "fps":scene.settings.fps, "aperture":samples(0), "focus":samples(1)
                    }});
                    if stage {
                        cameras[0]["extras"]["lichtkern"]["distance"] = samples(2);
                    }
                }
            }
        }

        Ok(cameras)
    }

    fn lights(
        &mut self,
        scene: &Scene,
        time: f32,
        stage: bool,
        included: &[Option<usize>],
        animation: &mut Animation<'_>,
    ) -> Result<Vec<Json>> {
        let meters = scene.meters();
        let mut lights = vec![];
        let sun = &scene.settings.sun;
        if !scene.settings.flat && sun.intensity > 0. && (stage || *sun != Sun::default()) {
            let q = Quat::from_rotation_arc(Vec3::Z, sun.direction.normalize());
            self.push(
                None,
                json!({"name":"Sun", "rotation":q,
            "extensions":{"KHR_lights_punctual":{"light":0}}}),
            );
            lights
            .push(json!({"name":"Sun","type":"directional","intensity":sun.intensity,"color":rgb(&sun.color)?}));
        }
        for (index, light) in scene.lights.iter().enumerate() {
            let id = self.nodes.len();
            let pose = |t| {
                let (position, dir) = light.pose(t)?;
                Ok((
                    position,
                    Quat::from_rotation_arc(Vec3::NEG_Z, dir),
                    Vec3::ONE,
                ))
            };
            let (position, rotation, _) = pose(time)?;
            let parent = if let Some(mount) = light.mount {
                let Some(remapped) = included[mount] else {
                    continue;
                };
                Some(remapped)
            } else {
                None
            };
            self.push(parent,
            json!({"name":format!("Light {}", index + 1), "translation":position*meters,"rotation":rotation,
            "extensions":{"KHR_lights_punctual":{"light":lights.len()}}}),
        );
            // Preserve inverse-square attenuation when scene units become meters.
            let mut source = json!({"name":format!("Light {}", index + 1),"type":"point","color":rgb(&light.color)?,
            "intensity":power(scene,light,time)*meters*meters});
            if light.to.is_some() {
                let outer = light.cone();
                source["type"] = json!("spot");
                source["spot"] =
                    json!({"outerConeAngle":outer,"innerConeAngle":(0.36+0.64*outer.cos()).acos()});
            }
            lights.push(source);
            if light
                .position
                .iter()
                .chain(light.to.iter().flatten())
                .any(|v| matches!(v, Value::Motion { .. }))
            {
                animation.transform(id, pose)?;
            }
        }

        Ok(lights)
    }
}
impl Document {
    fn pack(self, textures: &[(&str, Vec<u8>)]) -> Result<Packed> {
        let Document {
            mut root,
            mut buffer,
        } = self;
        let meshes = root["meshes"].as_array().unwrap().len();
        let mut offset = buffer.data.len();
        if !textures.is_empty() {
            let mut images = Vec::with_capacity(textures.len());
            for (mime, bytes) in textures {
                let view = buffer.views.len();
                buffer
                    .views
                    .push(json!({"buffer":0, "byteOffset":offset, "byteLength":bytes.len()}));
                offset += bytes.len().next_multiple_of(4);
                images.push(json!({"bufferView":view, "mimeType":mime}));
            }
            root["textures"] =
                Json::Array((0..images.len()).map(|i| json!({"source":i})).collect());
            root["images"] = Json::Array(images);
        }
        root["buffers"] = json!([{"byteLength":offset}]);
        root["bufferViews"] = Json::Array(buffer.views);
        root["accessors"] = Json::Array(buffer.accessors);
        let mut json = serde_json::to_vec(&root)?;
        json.resize(json.len().next_multiple_of(4), b' ');
        Ok(Packed {
            meshes,
            json,
            data: buffer.data,
        })
    }
}

pub(super) struct Packed {
    meshes: usize,
    json: Vec<u8>,
    data: Vec<u8>,
}

impl Packed {
    fn len(&self) -> usize {
        28 + self.json.len() + self.data.len()
    }

    fn write_to(&self, out: &mut impl std::io::Write) -> Result<()> {
        let total = u32::try_from(self.len())?;
        out.write_all(b"glTF")?;
        out.write_all(&2u32.to_le_bytes())?;
        out.write_all(&total.to_le_bytes())?;
        for (tag, bytes) in [(b"JSON", &self.json), (b"BIN\0", &self.data)] {
            out.write_all(&(bytes.len() as u32).to_le_bytes())?;
            out.write_all(tag)?;
            out.write_all(bytes)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_width_reserves_restart_and_aligns_the_next_stream() {
        for (count, component) in [(255, 5121), (256, 5123), (65535, 5123), (65536, 5125)] {
            let mut buffer = Buffer::default();
            let index = buffer.indices(&[0, 1, count as u32 - 1], count, Some(Goal::Size));
            assert_eq!(buffer.accessors[index]["componentType"], component);
            assert_eq!(buffer.data.len() % 4, 0);
        }
    }
}
