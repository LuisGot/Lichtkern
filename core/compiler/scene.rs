mod motion;

use crate::compiler::mesh::{Mesh, Shape};
use anyhow::{Context, Result, ensure};
use glam::{Mat4, Vec3, Vec4};
pub use motion::{Ease, Transform, Value};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Material {
    pub color: Option<String>,
    pub map: Option<crate::compiler::media::Map>,
    #[serde(rename = "normalMap", skip_serializing_if = "Option::is_none")]
    pub normal_map: Option<crate::compiler::media::Map>,
    #[serde(rename = "ormMap", skip_serializing_if = "Option::is_none")]
    pub orm_map: Option<crate::compiler::media::Map>,
    pub coat: f32,
    #[serde(rename = "coatRoughness")]
    pub coat_roughness: f32,
    pub transmission: f32,
    pub ior: f32,
    pub thickness: Option<f32>,
    pub metallic: Value,
    pub roughness: Value,
    pub emission: Value,
    pub unlit: bool,
    #[serde(rename = "castShadow")]
    pub cast_shadow: Option<bool>,
    pub opacity: Value,
}

impl Material {
    pub fn depth(&self, mesh: &Mesh) -> f32 {
        self.thickness
            .unwrap_or_else(|| (mesh.max - mesh.min).min_element())
    }

    pub fn pigment(&self, map: usize) -> &str {
        self.color
            .as_deref()
            .unwrap_or(if map > 0 || self.transmission > 0. {
                "#ffffff"
            } else {
                "#dedbd5"
            })
    }
}

impl Default for Material {
    fn default() -> Self {
        Self {
            color: None,
            map: None,
            normal_map: None,
            orm_map: None,
            coat: 0.,
            coat_roughness: 0.1,
            transmission: 0.,
            ior: 1.5,
            thickness: None,
            metallic: Value::default(),
            roughness: Value::Constant(0.45),
            emission: Value::default(),
            unlit: false,
            cast_shadow: None,
            opacity: Value::Constant(1.),
        }
    }
}

pub fn rgb(color: &str) -> Result<Vec3> {
    let hex = color.strip_prefix('#').unwrap_or(color);
    ensure!(
        matches!(hex.len(), 3 | 6) && hex.bytes().all(|b| b.is_ascii_hexdigit()),
        "Use #RGB or #RRGGBB for colors"
    );
    let v = u32::from_str_radix(hex, 16)?;
    let channel = |i: u32| {
        let c = if hex.len() == 3 {
            ((v >> (4 * i)) & 15) * 17
        } else {
            (v >> (8 * i)) & 255
        };
        let x = c as f32 / 255.;
        if x <= 0.04045 {
            x / 12.92
        } else {
            ((x + 0.055) / 1.055).powf(2.4)
        }
    };
    Ok(Vec3::new(channel(2), channel(1), channel(0)))
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Override {
    source: String,
    fields: Vec<String>,
}

pub fn part_location(path: &str, source: Option<&str>, edits: Option<&[Override]>) -> String {
    let mut label = match source {
        Some(site) => format!("{path} ({site})"),
        None => path.to_owned(),
    };
    for edit in edits.unwrap_or_default() {
        label.push_str(&format!(
            " · {} from {}",
            edit.fields.join(", "),
            edit.source
        ));
    }
    label
}

#[derive(Deserialize)]
struct Node {
    name: String,
    source: Option<String>,
    overrides: Option<Box<[Override]>>,
    transform: Transform,
    bounds: Option<[Vec3; 2]>,
    shape: Option<Shape>,
    blend: Option<String>,
    instance: Option<usize>,
    unit: Option<Unit>,
    #[serde(default)]
    material: Material,
    #[serde(default)]
    children: Vec<Node>,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Sun {
    pub direction: Vec3,
    pub angle: Option<f32>,
    pub color: String,
    pub intensity: f32,
}
impl Default for Sun {
    fn default() -> Self {
        Self {
            direction: Vec3::new(-0.65, 0.82, 0.56),
            angle: None,
            color: "#fff1e0".into(),
            intensity: 3.0,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Aim {
    Point([Value; 3]),
    Angles {
        yaw: Value,
        pitch: Value,
        distance: Value,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Camera {
    pub from: Option<[Value; 3]>,
    pub to: Option<Aim>,
    pub fov: Value,
    pub aperture: Value,
    pub focus: Option<Value>,
    pub ortho: Option<Value>,
}
impl Camera {
    pub fn check(&self) -> Result<()> {
        ensure!(
            self.aperture.in_range(0., f32::MAX)
                && (self.ortho.is_none() || self.aperture.in_range(0., 0.)),
            "Use a non-negative aperture on a perspective camera"
        );
        if let Some(focus) = &self.focus {
            ensure!(
                focus.in_range(f32::MIN_POSITIVE, f32::MAX),
                "Focus distance must be positive"
            );
        }
        ensure!(
            self.fov.in_range(0.1, 179.0_f32.next_down())
                && self
                    .ortho
                    .as_ref()
                    .is_none_or(|h| h.in_range(f32::MIN_POSITIVE, f32::MAX)),
            "Invalid camera projection"
        );
        if let Some(Aim::Angles {
            pitch, distance, ..
        }) = &self.to
        {
            ensure!(
                self.from.is_some(),
                "Specify a camera position for viewing angles"
            );
            ensure!(
                pitch.in_range(-90., 90.) && distance.in_range(f32::MIN_POSITIVE, f32::MAX),
                "Use camera pitch from -90 to 90 and a positive distance"
            );
        }
        for track in self
            .pose()
            .chain(&self.ortho)
            .chain(&self.focus)
            .chain([&self.aperture, &self.fov])
        {
            track.check()?
        }
        Ok(())
    }

    pub fn pose(&self) -> impl Iterator<Item = &Value> {
        let target = self.to.as_ref().map(|aim| match aim {
            Aim::Point(v) => v.each_ref(),
            Aim::Angles {
                yaw,
                pitch,
                distance,
            } => [yaw, pitch, distance],
        });
        self.from
            .iter()
            .flatten()
            .chain(target.into_iter().flatten())
    }

    pub fn zooms(&self) -> bool {
        matches!(self.fov, Value::Motion { .. }) || matches!(self.ortho, Some(Value::Motion { .. }))
    }
}

impl Default for Camera {
    fn default() -> Self {
        Self {
            from: None,
            to: None,
            fov: Value::Constant(32.),
            aperture: Value::default(),
            focus: None,
            ortho: None,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Light {
    #[serde(skip_serializing)]
    parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mount: Option<usize>,
    pub position: [Value; 3],
    pub color: String,
    pub power: Value,
    pub radius: f32,
    pub area: Option<[f32; 2]>,
    pub to: Option<[Value; 3]>,
    pub angle: Option<f32>,
    #[serde(default)]
    pub shadow: bool,
}

impl Light {
    pub fn pose(&self, time: f32) -> Result<(Vec3, Vec3)> {
        let point = |v: &[Value; 3]| Vec3::from_array(v.each_ref().map(|x| x.at(time)));
        let position = point(&self.position);
        let direction = if let Some(target) = &self.to {
            (point(target) - position)
                .try_normalize()
                .context("Spotlight must aim away from its source")?
        } else {
            Vec3::NEG_Z
        };
        Ok((position, direction))
    }

    pub fn ancestors<'a>(&self, parts: &'a [Part]) -> impl Iterator<Item = &'a Transform> {
        std::iter::successors(self.mount, |&i| parts[i].parent).map(|i| &parts[i].transform)
    }

    pub fn cone(&self) -> f32 {
        self.angle.unwrap_or(60.).to_radians() * 0.5
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reflection {
    pub y: f32,
    pub strength: Option<f32>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fog {
    pub density: f32,
    pub color: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Background {
    Paint(String),
    Studio { studio: String, y: Option<f32> },
}

impl Background {
    pub fn color(&self) -> Result<Vec4> {
        Ok(match self {
            Self::Studio { studio, .. } => rgb(studio)?.extend(-3.),
            Self::Paint(value) => match value.as_str() {
                "transparent" => Vec4::ZERO,
                "sky" => Vec3::ZERO.extend(-2.),
                "studio" => rgb("#2e3942")?.extend(-3.),
                _ => rgb(value)?.extend(1.),
            },
        })
    }
}

#[derive(Clone, Copy, Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Unit {
    M,
    Cm,
    Mm,
}

impl Unit {
    fn meters(self) -> f32 {
        match self {
            Self::M => 1.,
            Self::Cm => 0.01,
            Self::Mm => 0.001,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Contrast {
    Low,
    High,
}

#[derive(Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Settings {
    pub reflection: Option<Reflection>,
    pub fog: Option<Fog>,
    pub flat: bool,
    pub fps: f32,
    pub shutter: f32,
    pub duration: f32,
    pub unit: Unit,
    pub size: [u32; 2],
    pub camera: Camera,
    pub background: Option<Background>,
    pub sun: Sun,
    pub ambient: f32,
    pub exposure: f32,
    pub contrast: Option<Contrast>,
    pub bloom: f32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            reflection: None,
            fog: None,
            flat: false,
            fps: 60.,
            shutter: 0.,
            duration: 1.,
            unit: Unit::M,
            size: [1280, 720],
            camera: Camera::default(),
            sun: Sun::default(),
            background: None,
            ambient: 1.,
            exposure: 0.,
            contrast: None,
            bloom: 0.,
        }
    }
}

#[derive(Deserialize)]
pub struct Model {
    #[serde(default)]
    images: Vec<crate::compiler::media::Map>,
    #[serde(default)]
    lights: Vec<Light>,
    settings: Settings,
    children: Vec<Node>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Part {
    pub path: String,
    #[serde(skip)]
    pub source: Option<String>,
    #[serde(skip)]
    pub overrides: Option<Box<[Override]>>,
    pub parent: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<Unit>,
    pub transform: Transform,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<[Vec3; 2]>,
    pub mesh: Option<usize>,
    pub color: Vec3,
    pub material: Material,
    pub map: usize,
    pub normal_map: usize,
    pub orm_map: usize,
    pub translucent: bool,
}

pub struct Scene {
    pub lights: Vec<Light>,
    pub settings: Settings,
    pub maps: Vec<crate::compiler::media::Map>,
    pub parts: Vec<Part>,
    pub meshes: Vec<Mesh>,
    pub frames: u32,
    pub has_blend_modes: bool,
}

impl Model {
    pub fn compile(self) -> Result<Scene> {
        let settings = self.settings;
        ensure!(
            settings.fps > 0. && settings.duration > 0.,
            "fps and duration must be positive"
        );
        ensure!(
            settings.sun.direction.length_squared() > 0. && settings.sun.intensity >= 0.,
            "Specify a sun direction and non-negative intensity"
        );
        if let Some(angle) = settings.sun.angle {
            ensure!(
                (0. ..180.).contains(&angle),
                "Sun angle must be at least 0 and below 180 degrees"
            );
        }
        rgb(&settings.sun.color)?;
        if let Some(bg) = &settings.background {
            let color = bg.color()?;
            ensure!(
                !settings.flat || color.w != -3.,
                "The studio is a 3D background"
            );
        }
        ensure!(
            !settings.size.contains(&0),
            "Specify a positive canvas size"
        );
        ensure!(
            (0.0..=1.0).contains(&settings.shutter),
            "Shutter must be a fraction from zero to one"
        );
        settings.camera.check()?;
        let frames = ((settings.fps * settings.duration).round() as u32).max(1);
        ensure!(
            settings.ambient >= 0. && settings.bloom >= 0.,
            "Ambient and bloom must be non-negative"
        );
        for light in &self.lights {
            for axis in light.position.iter().chain(light.to.iter().flatten()) {
                axis.check()?;
            }
            light.power.check()?;
            ensure!(
                light
                    .angle
                    .is_none_or(|a| light.to.is_some() && (0.1..=180.).contains(&a)),
                "Specify a spotlight target and an angle from 0.1 to 180 degrees"
            );
            rgb(&light.color)?;
            ensure!(
                light.power.in_range(0., f32::MAX) && light.radius >= 0.,
                "Light power and radius must be non-negative"
            );
        }
        if let Some(fog) = &settings.fog {
            ensure!(fog.density >= 0., "Invalid fog density");
            if let Some(color) = &fog.color {
                rgb(color)?;
            }
        }
        if let Some(reflection) = &settings.reflection {
            ensure!(!settings.flat, "Reflections require a 3D scene");
            ensure!(
                reflection.strength.is_none_or(|v| (0.0..=1.0).contains(&v)),
                "Reflection strength must be between zero and one"
            );
        }
        let mut scene = Scene {
            lights: self.lights,
            settings,
            maps: self.images,
            parts: Vec::new(),
            meshes: Vec::new(),

            frames,
            has_blend_modes: false,
        };
        scene.visit(self.children, None, scene.meters(), &mut HashMap::new())?;
        ensure!(!scene.meshes.is_empty(), "Add a shape to your model");
        for light in &mut scene.lights {
            light.mount = if let Some(path) = light.parent.take() {
                Some(
                    scene
                        .parts
                        .iter()
                        .position(|p| p.path == path)
                        .with_context(|| format!("Unknown light parent {path}"))?,
                )
            } else {
                None
            };
        }
        Ok(scene)
    }
}

impl Scene {
    fn visit(
        &mut self,
        nodes: Vec<Node>,
        parent: Option<usize>,
        units: f32,
        cache: &mut HashMap<String, usize>,
    ) -> Result<()> {
        let mut names = HashSet::new();
        for Node {
            name,
            source,
            overrides,
            mut transform,
            bounds,
            shape,
            blend,
            instance,
            unit,
            mut material,
            children,
        } in nodes
        {
            ensure!(
                !name.trim().is_empty() && !name.contains('/'),
                "Use non-empty part names without /"
            );
            let path = match parent {
                Some(i) => format!("{}/{name}", self.parts[i].path),
                None => name.clone(),
            };
            ensure!(names.insert(name), "Duplicate part {path}");
            self.has_blend_modes |= blend.is_some();
            let location = || part_location(&path, source.as_deref(), overrides.as_deref());
            if let Some([lo, hi]) = bounds {
                ensure!(
                    lo.cmple(hi).all() && lo != hi,
                    "Invalid sequence bounds on {}",
                    location()
                );
            }
            transform.check().with_context(location)?;
            let child_units = unit.map_or(units, Unit::meters);
            if unit.is_some() {
                transform.conversion = Some(child_units / units);
            }
            material.unlit |= self.settings.flat;
            for track in [
                &material.opacity,
                &material.metallic,
                &material.roughness,
                &material.emission,
            ] {
                track.check().with_context(location)?;
            }
            ensure!(
                material.opacity.in_range(0., 1.),
                "Use opacity from 0 to 1 on {}",
                location()
            );
            let mut texture =
                |source: crate::compiler::media::Map| source.register(self).with_context(location);
            let map = material
                .map
                .take()
                .map(&mut texture)
                .transpose()?
                .unwrap_or(0);
            let mut slot = |source| -> Result<usize> {
                use crate::compiler::media::Map;
                match source {
                    Some(Map::Image(data)) => texture(Map::Linear { data }),
                    Some(map @ Map::Index(_)) => texture(map),
                    None => Ok(0),
                    _ => anyhow::bail!("Normal and ORM maps require a bitmap or path"),
                }
            };
            let normal = slot(material.normal_map.take())?;
            let orm = slot(material.orm_map.take())?;
            ensure!(
                !material.unlit || (normal == 0 && orm == 0),
                "Use normalMap and ormMap on lit 3D surfaces at {}",
                location()
            );
            let color = rgb(material.pigment(map)).with_context(location)?;
            ensure!(
                material.roughness.in_range(0., 1.)
                    && material.metallic.in_range(0., 1.)
                    && material.emission.in_range(0., f32::MAX)
                    && (0. ..=1.).contains(&material.coat)
                    && (0. ..=1.).contains(&material.coat_roughness)
                    && (0. ..=1.).contains(&material.transmission)
                    && material.ior >= 1.
                    && material.thickness.is_none_or(|d| d >= 0.),
                "Invalid material on {}",
                location()
            );
            ensure!(
                material.coat == 0. || (!material.unlit && !self.settings.flat),
                "Use coat on a lit 3D surface at {}",
                location()
            );
            let translucent = !self.settings.flat
                && ((map > 0 && self.maps[map - 1].has_alpha())
                    || !matches!(material.opacity, Value::Constant(1.)));
            ensure!(
                material.transmission == 0. || (!material.unlit && !translucent),
                "Use transmission on a lit 3D surface with full opacity at {}",
                location()
            );
            let mesh = if let Some(index) = instance {
                Some(
                    self.parts
                        .get(index)
                        .and_then(|p| p.mesh)
                        .context("Missing source mesh")?,
                )
            } else if let Some(shape) = shape {
                let key = if matches!(
                    shape,
                    Shape::Morph { .. } | Shape::Pin { .. } | Shape::Mesh { dynamic: true, .. }
                ) {
                    format!("animated{}", self.parts.len())
                } else {
                    serde_json::to_string(&shape)?
                };
                Some(if let Some(&id) = cache.get(&key) {
                    id
                } else {
                    let id = self.meshes.len();
                    self.meshes.push(shape.build().with_context(location)?);
                    cache.insert(key, id);
                    id
                })
            } else {
                None
            };
            if let (Some([lo, hi]), Some(id)) = (bounds, mesh) {
                let pose = &self.meshes[id];
                ensure!(
                    lo.cmple(pose.min).all() && pose.max.cmple(hi).all(),
                    "Sequence bounds do not contain {}",
                    location()
                );
            }
            let targets = mesh.map_or(0, |id| self.meshes[id].targets.len());
            ensure!(
                transform.morph.in_range(0., targets as f32),
                "Use a morph index from 0 to {targets} at {}",
                location()
            );
            let index = self.parts.len();
            self.parts.push(Part {
                path,
                source,
                overrides,
                parent,
                unit,
                transform,
                bounds,
                mesh,
                map,
                normal_map: normal,
                orm_map: orm,
                translucent,
                color,
                material,
            });
            self.visit(children, Some(index), child_units, cache)?;
        }
        Ok(())
    }

    pub fn meters(&self) -> f32 {
        self.settings.unit.meters()
    }

    pub fn matrices(&self, time: f32, include_hidden: bool) -> Vec<Mat4> {
        let mut matrices = Vec::with_capacity(self.parts.len());
        for part in &self.parts {
            let world = part.parent.map_or(Mat4::IDENTITY, |i| matrices[i]);
            matrices.push(part.transform.world(world, time, include_hidden));
        }
        matrices
    }

    pub fn bounds(&self, id: usize, mat: Mat4) -> (Vec3, Vec3) {
        let mesh = &self.meshes[id];
        Self::transform_bounds(mesh.min, mesh.max, mat)
    }

    pub fn transform_bounds(min: Vec3, max: Vec3, mat: Mat4) -> (Vec3, Vec3) {
        let size = max - min;
        let half = (mat.x_axis.truncate().abs() * size.x
            + mat.y_axis.truncate().abs() * size.y
            + mat.z_axis.truncate().abs() * size.z)
            * 0.5;
        let center = mat.transform_point3((min + max) * 0.5);
        (center - half, center + half)
    }
}
