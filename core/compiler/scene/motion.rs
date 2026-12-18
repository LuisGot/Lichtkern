use anyhow::{Result, ensure};
use glam::{EulerRot, Mat4, Quat, Vec3};
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Value {
    Constant(f32),
    Motion {
        #[serde(deserialize_with = "motion_keys")]
        keys: Vec<[f32; 2]>,
        ease: Ease,
    },
}

fn motion_keys<'de, D: serde::Deserializer<'de>>(data: D) -> Result<Vec<[f32; 2]>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Keys {
        Samples(String),
        Points(Vec<[f32; 2]>),
    }
    match Keys::deserialize(data)? {
        Keys::Points(points) => Ok(points),
        Keys::Samples(bytes) => {
            let keys = crate::compiler::mesh::unpack::<[f32; 2]>(bytes)
                .map_err(serde::de::Error::custom)?;
            if keys.iter().flatten().any(|v| !v.is_finite()) {
                return Err(serde::de::Error::custom("Non-finite animation sample"));
            }
            Ok(keys)
        }
    }
}

pub use crate::animation::Ease;

impl Default for Value {
    fn default() -> Self {
        Self::Constant(0.)
    }
}

impl Value {
    pub(super) fn in_range(&self, min: f32, max: f32) -> bool {
        match self {
            Self::Constant(v) => (min..=max).contains(v),
            Self::Motion { keys, .. } => keys.iter().all(|[_, v]| (min..=max).contains(v)),
        }
    }

    pub fn at(&self, time: f32) -> f32 {
        match self {
            Self::Constant(value) => *value,
            Self::Motion { keys, ease } => crate::animation::at(keys, *ease, time),
        }
    }

    pub(super) fn check(&self) -> Result<()> {
        if let Self::Motion { keys, .. } = self {
            ensure!(
                keys.len() >= 2 && keys.windows(2).all(|p| p[0][0] < p[1][0]),
                "Invalid keyframe times"
            );
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum Scale {
    Uniform(Value),
    Axes([Value; 3]),
}

impl Scale {
    fn tracks(&self) -> &[Value] {
        match self {
            Self::Uniform(v) => std::slice::from_ref(v),
            Self::Axes(v) => v,
        }
    }
}

impl Default for Scale {
    fn default() -> Self {
        Self::Uniform(Value::Constant(1.))
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Visibility {
    Flag(bool),
    Track(Value),
}

impl Visibility {
    /// Each interval is monotone. Find the first representable instant
    /// on the new side of 0.5 so playback only needs to count switches.
    pub fn playback(&self) -> serde_json::Value {
        let Self::Track(track @ Value::Motion { keys, ease }) = self else {
            return serde_json::json!(self);
        };
        let mut changes = Vec::new();
        for pair in keys.windows(2) {
            let [[mut a, x], [mut b, y]] = [pair[0], pair[1]];
            let active = x >= 0.5;
            if active == (y >= 0.5) {
                continue;
            }
            if !matches!(ease, Ease::Step) {
                loop {
                    let t = a.midpoint(b);
                    if t <= a || t >= b {
                        break;
                    }
                    if (track.at(t) >= 0.5) == active {
                        a = t
                    } else {
                        b = t
                    }
                }
            }
            changes.push(b);
        }
        serde_json::json!({"initial":keys[0][1]>=0.5,"changes":changes})
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct Transform {
    x: Value,
    y: Value,
    z: Value,
    rx: Value,
    ry: Value,
    rz: Value,
    scale: Scale,
    pub morph: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visible: Option<Visibility>,
    #[serde(skip_deserializing)]
    pub(super) conversion: Option<f32>,
}

impl Transform {
    pub fn pose(&self) -> [&Value; 6] {
        [&self.x, &self.y, &self.z, &self.rx, &self.ry, &self.rz]
    }

    fn tracks(&self) -> impl Iterator<Item = &Value> {
        self.pose()
            .into_iter()
            .chain(self.scale.tracks())
            .chain([&self.morph])
    }

    fn moves(&self) -> bool {
        self.tracks().any(|v| matches!(v, Value::Motion { .. }))
    }

    pub fn animated(&self) -> bool {
        self.switches() || self.moves()
    }

    pub fn visibility_steps(&self) -> Option<&[[f32; 2]]> {
        match &self.visible {
            Some(Visibility::Track(Value::Motion {
                keys,
                ease: Ease::Step,
            })) if !self.moves() => Some(keys),
            _ => None,
        }
    }

    pub fn switches(&self) -> bool {
        matches!(self.visible, Some(Visibility::Track(Value::Motion { .. })))
    }

    pub fn shown(&self, t: f32) -> bool {
        match &self.visible {
            Some(Visibility::Flag(v)) => *v,
            Some(Visibility::Track(value)) => value.at(t) >= 0.5,
            None => true,
        }
    }

    pub(super) fn check(&self) -> Result<()> {
        if let Some(Visibility::Track(v)) = &self.visible {
            v.check()?;
        }
        for v in self.pose() {
            v.check()?
        }
        self.morph.check()?;
        for v in self.scale.tracks() {
            v.check()?;
            ensure!(
                v.in_range(f32::MIN_POSITIVE, f32::MAX),
                "Scale must be positive"
            );
        }
        Ok(())
    }

    pub fn trs(&self, t: f32) -> (Vec3, Quat, Vec3) {
        let p = Vec3::new(self.x.at(t), self.y.at(t), self.z.at(t));
        let q = Quat::from_euler(
            EulerRot::ZYX,
            self.rz.at(t).to_radians(),
            self.ry.at(t).to_radians(),
            self.rx.at(t).to_radians(),
        );
        (p, q, self.scale(t) * self.conversion.unwrap_or(1.))
    }

    pub fn max_scale(&self) -> f32 {
        let axis = self
            .scale
            .tracks()
            .iter()
            .map(|value| match value {
                Value::Constant(v) => *v,
                Value::Motion { keys, .. } => keys.iter().map(|k| k[1]).fold(0., f32::max),
            })
            .fold(0., f32::max);
        axis * self.conversion.unwrap_or(1.)
    }

    pub fn scale(&self, t: f32) -> Vec3 {
        match &self.scale {
            Scale::Uniform(value) => Vec3::splat(value.at(t)),
            Scale::Axes([x, y, z]) => Vec3::new(x.at(t), y.at(t), z.at(t)),
        }
    }

    pub fn world(&self, parent: Mat4, time: f32, include_hidden: bool) -> Mat4 {
        if !include_hidden && (!self.shown(time) || parent.w_axis.w == 0.) {
            Mat4::ZERO
        } else {
            parent * self.matrix(time)
        }
    }

    pub fn matrix(&self, time: f32) -> Mat4 {
        let (p, q, s) = self.trs(time);
        Mat4::from_scale_rotation_translation(s, q, p)
    }
}
