use crate::compiler::scene::{Scene, Value};
use anyhow::{Result, ensure};

use glam::camera::rh::{proj::directx, view};
use glam::{Mat4, Vec3, Vec4};

#[derive(Clone, Copy, serde::Serialize)]
pub struct Pose {
    #[serde(rename = "from")]
    pub eye: Vec3,
    #[serde(rename = "to")]
    pub target: Vec3,
    focus: f32,
    #[serde(flatten)]
    projection: Projection,
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(untagged)]
enum Projection {
    Perspective { fov: f32, aperture: f32 },
    Orthographic { ortho: f32 },
}

#[derive(Clone, Copy)]
pub struct Frame {
    pub view_proj: Mat4,
    pub inverse: Mat4,
    pub eye: Vec4,
    pub focus: Vec4,
    pub ortho: f32,
    pub viewport: Vec4,
    pub lens: glam::Vec2,
}

#[derive(Clone, Copy)]
pub struct Bounds {
    pub center: Vec3,
    pub extent: Vec3,
}

impl Scene {
    pub fn envelope(&self) -> Bounds {
        let matrices = self.matrices(0., true);
        let mut min = Vec3::splat(f32::INFINITY);
        let mut max = -min;

        for (i, part) in self.parts.iter().enumerate() {
            let (lo, hi) = if let Some([lo, hi]) = part.bounds {
                // Inactive procedural poses can be absent while the view stays fixed.
                Self::transform_bounds(lo, hi, matrices[i])
            } else if let Some(mesh) = part.mesh {
                let geometry = &self.meshes[mesh];
                // A replay's later poses must not shift the studio, shadows
                // or automatic framing relative to the interactive scene.
                if geometry.dynamic && !geometry.targets.is_empty() {
                    let start = Vec3::splat(f32::INFINITY);
                    let (lo, hi) = geometry
                        .vertices
                        .iter()
                        .fold((start, -start), |(lo, hi), v| (lo.min(v.p), hi.max(v.p)));
                    Self::transform_bounds(lo, hi, matrices[i])
                } else {
                    self.bounds(mesh, matrices[i])
                }
            } else {
                continue;
            };
            min = min.min(lo);
            max = max.max(hi);
        }
        Bounds {
            center: (min + max) * 0.5,
            extent: (max - min) * 0.5,
        }
    }

    pub fn frame(&self, bounds: Bounds, size: [u32; 2], time: f32) -> Result<Frame> {
        let [w, h] = size.map(|x| x as f32);
        let aspect = w / h;
        let settings = &self.settings;
        let camera = &settings.camera;
        let point = |v: &[Value; 3]| Vec3::from_array(v.each_ref().map(|x| x.at(time)));
        let radius = bounds.extent.length().max(0.00001);
        let target = match &camera.to {
            Some(crate::compiler::scene::Aim::Point(position)) => point(position),
            Some(crate::compiler::scene::Aim::Angles {
                yaw,
                pitch,
                distance,
            }) => {
                let rotation = glam::Quat::from_rotation_y(yaw.at(time).to_radians())
                    * glam::Quat::from_rotation_x(pitch.at(time).to_radians());
                point(camera.from.as_ref().unwrap()) + rotation * -Vec3::Z * distance.at(time)
            }
            None => bounds.center,
        };
        let fov = camera.fov.at(time).to_radians();
        let ortho = camera.ortho.as_ref().map(|h| h.at(time));
        let outward = Vec3::new(0.44, 0.34, 1.).normalize();
        let right = Vec3::Y.cross(outward).normalize();
        let up = outward.cross(right);
        let extent = bounds.extent;
        let r = (right.abs().dot(extent) / aspect).max(up.abs().dot(extent));
        let eye = camera.from.as_ref().map_or_else(
            || {
                // Fit only once, so a change of focal length does not move the camera.
                let initial = camera.fov.at(0.).to_radians();
                let distance = outward.abs().dot(extent) + 1.08 * r / (initial * 0.5).tan();
                target + outward * distance
            },
            point,
        );
        ensure!(eye != target, "Camera position and target must differ");
        let span = radius;
        let near = span * 0.0005;
        let far = (eye.distance(bounds.center) + radius) * 1.5;
        let viewport = Vec4::new(w, h, near, far);
        let proj = projection(viewport, fov, ortho.unwrap_or(0.));
        let view_proj = proj * look_at(eye, target);
        Ok(Frame {
            view_proj,
            inverse: view_proj.inverse(),
            eye: eye.extend(time),
            focus: target.extend(radius),
            ortho: ortho.unwrap_or(0.),
            viewport,
            lens: glam::Vec2::new(
                camera.aperture.at(time),
                camera
                    .focus
                    .as_ref()
                    .map_or(eye.distance(target), |v| v.at(time)),
            ),
        })
    }
}

fn projection(viewport: Vec4, fov: f32, ortho: f32) -> Mat4 {
    let aspect = viewport.x / viewport.y;
    let near = viewport.z;
    if ortho > 0. {
        let y = ortho * 0.5;
        let x = y * aspect;
        directx::orthographic(-x, x, -y, y, viewport.w, near)
    } else {
        directx::perspective_infinite_reverse(fov, aspect, near)
    }
}

pub fn look_at(eye: Vec3, target: Vec3) -> Mat4 {
    let dir = (target - eye).normalize();
    view::look_at_mat4(
        eye,
        target,
        if dir.y.abs() > 0.99999 {
            -Vec3::Z
        } else {
            Vec3::Y
        },
    )
}

impl Frame {
    pub fn pose(&self, scene: &Scene) -> Pose {
        Pose {
            eye: self.eye.truncate(),
            target: self.focus.truncate(),
            focus: self.lens.y,
            projection: if self.ortho > 0. {
                Projection::Orthographic { ortho: self.ortho }
            } else {
                Projection::Perspective {
                    fov: scene.settings.camera.fov.at(self.eye.w),
                    aperture: self.lens.x,
                }
            },
        }
    }

    pub fn orientation(&self) -> glam::Quat {
        glam::Quat::from_mat4(&look_at(self.eye.truncate(), self.focus.truncate())).conjugate()
    }
}

#[derive(Clone, Copy, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum View {
    Camera,
    Front,
    Back,
    Left,
    Right,
    Top,
    Bottom,
}

impl Frame {
    pub fn with_view(mut self, bounds: Bounds, side: View) -> Self {
        let dir = match side {
            View::Camera => return self,
            View::Front => Vec3::Z,
            View::Back => -Vec3::Z,
            View::Right => Vec3::X,
            View::Left => -Vec3::X,
            View::Top => Vec3::Y,
            View::Bottom => -Vec3::Y,
        };
        let radius = bounds.extent.length();
        let eye = bounds.center + dir * radius * 2.;
        let view = look_at(eye, bounds.center);
        let half = |axis| view.row(axis).truncate().abs().dot(bounds.extent);
        let aspect = self.viewport.x / self.viewport.y;
        let y = half(1).max(half(0) / aspect) * 1.08;
        let x = y * aspect;
        self.ortho = y * 2.;
        self.lens = glam::Vec2::new(0., 2. * radius);
        self.view_proj = directx::orthographic(-x, x, -y, y, 4. * radius, 0.) * view;
        self.inverse = self.view_proj.inverse();
        self.eye = eye.extend(self.eye.w);
        self.focus = bounds.center.extend(radius);
        self
    }
}
