mod sweep;
use anyhow::{Result, ensure};
use base64::{Engine, prelude::BASE64_STANDARD};
use bytemuck::{Pod, Zeroable};
use glam::{Vec2, Vec3};
use serde::{Deserialize, Serialize};
use std::f32::consts::{PI, TAU};

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum TypeSize {
    Em(f32),
    Fit(Vec2),
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Shape {
    Box {
        size: Vec3,
    },
    Sphere {
        radius: f32,
        segments: usize,
    },
    Panel {
        size: Vec2,
        radius: f32,
        depth: f32,
        bevel: Vec2,
    },
    Cylinder {
        radius: f32,
        height: f32,
        bevel: Vec2,
        segments: usize,
    },
    Torus {
        radius: f32,
        tube: f32,
        segments: usize,
    },
    Lathe {
        profile: Vec<Vec2>,
        segments: usize,
        closed: bool,
        bevel: f32,
    },
    Sweep {
        profile: Vec<Vec2>,
        points: Vec<Vec3>,
        up: Option<Vec3>,
        caps: bool,
        bend: f32,
        bevel: f32,
    },
    Tube {
        points: Vec<Vec3>,
        bend: f32,
        caps: bool,
        radius: f32,
        segments: usize,
    },
    Line {
        points: Vec<Vec2>,
        width: f32,
        closed: bool,
    },
    Path {
        d: String,
        stroke: Option<f32>,
        depth: f32,
    },
    Circle {
        radius: f64,
        segments: u32,
        depth: f32,
    },
    Polygon {
        points: Vec<Vec2>,
        depth: f32,
        smooth: bool,
    },
    Text {
        content: String,
        size: TypeSize,
        depth: f32,
        font: Option<Vec<String>>,
        weight: u16,
        tracking: f32,
    },
    Pin {
        size: [f64; 2],
        frames: Vec<[[f64; 2]; 4]>,
    },
    Morph {
        poses: Vec<Shape>,
    },
    Mesh {
        #[serde(default)]
        dynamic: bool,
        #[serde(default, rename = "generatedUv")]
        generated_uv: bool,
        positions: String,
        indices: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        motion: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        axis: Option<usize>,
        normals: Option<String>,
        uv: Option<String>,
    },
}

#[repr(C)]
#[derive(Copy, Clone, Pod, Zeroable)]
pub struct Vertex {
    pub p: Vec3,
    pub n: Vec3,
    pub uv: Vec2,
}

#[derive(Clone)]
pub struct Target(pub Vec<Vertex>);

#[derive(Clone, Default)]
pub struct Mesh {
    pub dynamic: bool,
    pub targets: Vec<Target>,
    pub vertices: Vec<Vertex>,
    pub indices: Vec<u32>,
    pub authored_uv: bool,
    pub min: Vec3,
    pub max: Vec3,
}

// Profile from cap center to cap center. The pair gives the two independent rim radii.
fn rounded_rim(radius: f32, height: f32, bevel: Vec2, arc: usize) -> Result<Vec<(Vec2, Vec2)>> {
    ensure!(
        height > 0.
            && bevel.min_element() >= 0.
            && bevel.max_element() <= radius
            && bevel.x + bevel.y <= height,
        "Bevel must fit inside the profile and depth"
    );
    let rows = 2 * arc + 3;
    Ok((0..=rows)
        .map(|j| {
            let k = j.min(rows - j);
            let (sign, b) = if k == j {
                (-1., bevel.x)
            } else {
                (1., bevel.y)
            };
            let (x, y) = match k {
                0 | 1 => (0., 1.),
                k if k == arc + 1 => (1., 0.),
                _ => ((k - 1) as f32 * PI * 0.5 / arc as f32).sin_cos(),
            };
            let r = if k == 0 { 0. } else { radius - b * (1. - x) };
            (
                Vec2::new(r, sign * (height * 0.5 - b * (1. - y))),
                Vec2::new(x, sign * y),
            )
        })
        .collect())
}

impl Shape {
    pub fn build(self) -> Result<Mesh> {
        let mut mesh = Mesh::default();
        match self {
            Self::Box { size } => {
                ensure!(size.min_element() > 0., "Use positive box dimensions");
                mesh.cuboid(size * 0.5);
            }
            Self::Sphere { radius, segments } => {
                check_round(radius, segments)?;
                let rows = (segments / 2).max(4);
                mesh.revolve(segments, rows, |v| {
                    let (y, r) = ((v - 0.5) * PI).sin_cos();
                    let n = Vec2::new(r.max(0.), y);
                    (n * radius, n)
                });
            }
            Self::Panel {
                size,
                radius,
                depth,
                bevel,
            } => {
                let half = size * 0.5;
                ensure!(
                    radius > 0. && radius <= half.min_element(),
                    "Corner radius must fit inside the rectangle"
                );
                let core = half - Vec2::splat(radius);
                let rim = rounded_rim(radius, depth, bevel, 8)?;
                let start = mesh.indices.len();
                // Each corner follows a quarter of the same rolled profile as a cylinder.
                mesh.grid(4 * 17 + 1, rim.len(), |i, j| {
                    let quadrant = i / 17 % 4;
                    let delta = i % 17;
                    let (y, x) = match delta {
                        0 => (0., 1.),
                        16 => (1., 0.),
                        _ => (delta as f32 * PI / 32.).sin_cos(),
                    };
                    let sign = Vec2::new(
                        if matches!(quadrant, 0 | 3) { 1. } else { -1. },
                        if quadrant < 2 { 1. } else { -1. },
                    );
                    let dir = if quadrant % 2 == 0 {
                        Vec2::new(x, y)
                    } else {
                        Vec2::new(y, x)
                    } * sign;
                    let (q, n) = rim[j];
                    let xy = if j == 0 || j + 1 == rim.len() {
                        Vec2::ZERO
                    } else {
                        core * sign + dir * q.x
                    };
                    Vertex {
                        p: xy.extend(q.y),
                        n: (n.x * dir).extend(n.y),
                        uv: Vec2::splat(0.5) + xy / size * Vec2::new(1., -1.),
                    }
                });
                mesh.collapse(start);
            }
            Self::Cylinder {
                radius,
                height,
                bevel,
                segments,
            } => {
                check_round(radius, segments)?;
                let half = height * 0.5;
                ensure!(half > 0., "Use a positive cylinder height");
                if bevel == Vec2::ZERO {
                    mesh.lathe(
                        &[
                            Vec2::new(0., -half),
                            Vec2::new(radius, -half),
                            Vec2::new(radius, half),
                            Vec2::new(0., half),
                        ],
                        segments,
                    )?;
                } else {
                    let rim = rounded_rim(radius, height, bevel, (segments / 8).clamp(4, 24))?;
                    let rows = rim.len() - 1;
                    mesh.revolve(segments, rows, |v| rim[(v * rows as f32).round() as usize]);
                }
            }
            Self::Torus {
                radius,
                tube,
                segments,
            } => {
                check_round(radius, segments)?;
                ensure!(
                    tube > 0. && tube < radius,
                    "Tube radius must be positive and smaller than ring radius"
                );
                mesh.revolve(segments, (segments / 4).max(12), |v| {
                    let (y, r) = (v.fract() * TAU).sin_cos();
                    let n = Vec2::new(r, y);
                    (Vec2::X * radius + n * tube, n)
                });
            }
            Self::Lathe {
                profile,
                segments,
                closed,
                bevel,
            } => {
                check_round(1., segments)?;
                mesh.turn(profile, segments, closed, bevel)?;
            }
            Self::Sweep {
                profile,
                points,
                up,
                caps,
                bend,
                bevel,
            } => {
                mesh.sweep(&points, profile, bend, bevel, caps, up)?;
            }
            Self::Tube {
                points,
                bend,
                caps,
                radius,
                segments,
            } => {
                check_round(radius, segments)?;
                mesh.tube(&points, radius, segments, caps, bend)?;
            }
            Self::Line {
                points,
                width,
                closed,
            } => mesh.stroke(&points, width, closed)?,
            Self::Path { d, stroke, depth } => mesh.path(&d, stroke, depth)?,
            Self::Circle {
                radius,
                segments,
                depth,
            } => {
                ensure!(radius > 0. && segments >= 3, "Invalid circle");
                // Match the polygon coordinates authored in JavaScript before rounding to f32.
                let mut points = Vec::new();
                points.try_reserve_exact(segments as usize)?;
                for i in 0..segments {
                    let a = std::f64::consts::TAU * f64::from(i) / f64::from(segments);
                    points.push(Vec2::new(
                        (a.cos() * radius) as f32,
                        (a.sin() * radius) as f32,
                    ));
                }
                mesh.polygon(&points, depth, false)?;
            }
            Self::Polygon {
                points,
                depth,
                smooth,
            } => mesh.polygon(&points, depth, smooth)?,
            Self::Text {
                content,
                size,
                depth,
                font,
                weight,
                tracking,
            } => mesh.text(&content, size, depth, font.as_deref(), weight, tracking)?,
            Self::Pin { size, frames } => mesh.pin(size, &frames)?,
            Self::Morph { poses } => {
                ensure!(poses.len() >= 2, "Provide at least two mesh poses");
                let mut poses = poses.into_iter();
                mesh = poses.next().unwrap().build()?;
                ensure!(mesh.targets.is_empty(), "Use plain meshes as morph poses");
                for pose in poses {
                    let mut target = pose.build()?;
                    ensure!(
                        target.vertices.len() == mesh.vertices.len()
                            && target.indices == mesh.indices
                            && target.targets.is_empty(),
                        "Morph poses must have matching topology"
                    );
                    for (to, from) in target.vertices.iter_mut().zip(&mesh.vertices) {
                        to.uv = from.uv;
                    }
                    mesh.targets.push(Target(target.vertices));
                }
            }
            Self::Mesh {
                dynamic,
                generated_uv,
                motion,
                axis,
                positions,
                indices,
                normals,
                uv,
            } => {
                mesh.dynamic = dynamic;
                let positions = unpack::<Vec3>(positions)?;
                let indices = unpack::<u32>(indices)?;
                let normals = normals.map(unpack::<Vec3>).transpose()?;
                let uv = uv.map(unpack::<Vec2>).transpose()?;
                ensure!(
                    indices.len().is_multiple_of(3)
                        && indices.iter().all(|&i| (i as usize) < positions.len()),
                    "Use valid triples of vertex indices"
                );
                ensure!(
                    uv.as_ref().is_none_or(|v| v.len() == positions.len()),
                    "Provide one UV per vertex"
                );
                mesh.authored_uv = uv.is_some() && !generated_uv;
                ensure!(
                    positions.iter().all(|v| v.is_finite())
                        && normals.iter().flatten().all(|v| v.is_finite())
                        && uv.iter().flatten().all(|v| v.is_finite()),
                    "Use finite vertex data"
                );
                ensure!(
                    normals
                        .as_ref()
                        .is_none_or(|ns| ns.len() == positions.len()),
                    "Provide one normal per vertex"
                );
                mesh.indices = indices;
                mesh.vertices = positions
                    .into_iter()
                    .enumerate()
                    .map(|(i, p)| Vertex {
                        p,
                        n: normals.as_ref().map_or(Vec3::ZERO, |v| v[i]),
                        uv: uv.as_ref().map_or(Vec2::ZERO, |v| v[i]),
                    })
                    .collect();
                mesh.normals(normals.is_none())?;
                if !motion.is_empty() {
                    let base = mesh.vertices.clone();
                    let mut targets = Vec::with_capacity(motion.len());
                    for sample in motion {
                        mesh.deform(&unpack::<f32>(sample)?, axis)?;
                        targets.push(Target(mesh.vertices.clone()));
                    }
                    mesh.vertices = base;
                    mesh.targets = targets;
                }
            }
        }
        ensure!(!mesh.indices.is_empty(), "Geometry contains no triangles");
        mesh.update_bounds();
        Ok(mesh)
    }
}

pub(crate) fn unpack<T: Pod>(data: String) -> Result<Vec<T>> {
    let bytes = BASE64_STANDARD.decode(data)?;
    let elements = bytes.chunks_exact(size_of::<T>());
    ensure!(elements.remainder().is_empty(), "Incomplete numeric data");
    Ok(elements.map(bytemuck::pod_read_unaligned).collect())
}

fn check_round(radius: f32, segments: usize) -> Result<()> {
    ensure!(
        radius > 0. && (3..=1024).contains(&segments),
        "Use a positive radius and 3–1024 segments"
    );
    Ok(())
}

impl Mesh {
    pub fn update_bounds(&mut self) {
        self.min = Vec3::splat(f32::INFINITY);
        self.max = Vec3::splat(f32::NEG_INFINITY);
        // A convex envelope of every pose also encloses each interpolation.
        for vertex in self
            .vertices
            .iter()
            .chain(self.targets.iter().flat_map(|t| t.0.iter()))
        {
            self.min = self.min.min(vertex.p);
            self.max = self.max.max(vertex.p);
        }
    }

    fn normals(&mut self, generate: bool) -> Result<()> {
        if generate {
            for tri in self.indices.as_chunks::<3>().0 {
                let [a, b, c] = tri.map(|i| self.vertices[i as usize].p);
                let n = (b - a).cross(c - a);
                for &v in tri {
                    self.vertices[v as usize].n += n;
                }
            }
        }
        for (i, v) in self.vertices.iter_mut().enumerate() {
            // Dynamic ribbons and sheets can collapse to zero area for a frame.
            // Those triangles cover no pixels. Keep a finite normal until they open.
            v.n = match v.n.try_normalize() {
                Some(n) => n,
                None if self.dynamic && generate && v.n.is_finite() => Vec3::Z,
                None => anyhow::bail!("Missing normal or degenerate triangle at vertex {i}"),
            };
        }
        Ok(())
    }

    pub fn deform(&mut self, positions: &[f32], axis: Option<usize>) -> Result<()> {
        ensure!(
            self.dynamic && self.targets.is_empty(),
            "Use a dynamic mesh for vertex edits"
        );
        ensure!(
            positions.iter().all(|n| n.is_finite()),
            "Use finite vertex positions"
        );
        if let Some(axis) = axis {
            ensure!(
                axis < 3 && positions.len() == self.vertices.len(),
                "Invalid motion axis or vertex count"
            );
            for (v, &x) in self.vertices.iter_mut().zip(positions) {
                v.p[axis] = x;
                v.n = Vec3::ZERO;
            }
        } else {
            ensure!(
                positions.len() == self.vertices.len() * 3,
                "Use three positions per vertex"
            );
            for (v, p) in self.vertices.iter_mut().zip(positions.as_chunks::<3>().0) {
                v.p = Vec3::from_array(*p);
                v.n = Vec3::ZERO;
            }
        }
        self.normals(true)
    }

    pub fn at(&self, phase: f32) -> std::borrow::Cow<'_, [Vertex]> {
        use std::borrow::Cow;
        let pose = |i: usize| {
            if i == 0 {
                &self.vertices
            } else {
                &self.targets[i - 1].0
            }
        };
        let i = phase as usize;
        let mix = phase.fract();
        if mix == 0. {
            return Cow::Borrowed(pose(i));
        }
        let result = pose(i)
            .iter()
            .zip(pose(i + 1))
            .map(|(a, b)| Vertex {
                p: a.p.lerp(b.p, mix),
                n: a.n.lerp(b.n, mix).try_normalize().unwrap_or(a.n),
                uv: a.uv,
            })
            .collect();
        Cow::Owned(result)
    }

    pub fn weights(&self, phase: f32) -> Vec<f32> {
        (1..=self.targets.len())
            .map(|i| (1. - (phase - i as f32).abs()).max(0.))
            .collect()
    }

    fn revolve(&mut self, segments: usize, rows: usize, curve: impl Fn(f32) -> (Vec2, Vec2)) {
        let start = self.indices.len();
        self.grid(segments + 1, rows + 1, |i, j| {
            let u = i as f32 / segments as f32;
            let v = j as f32 / rows as f32;
            let (point, normal) = curve(v);
            let (sin, cos) = (TAU * u.fract()).sin_cos();
            let radial = Vec3::new(sin, 0., cos);
            Vertex {
                p: point.x * radial + point.y * Vec3::Y,
                n: normal.x * radial + normal.y * Vec3::Y,
                uv: Vec2::new(u, 1. - v),
            }
        });
        self.collapse(start);
    }

    // Drop the duplicated edges at poles and at the ends of zero-width flats.
    fn collapse(&mut self, start: usize) {
        let mut dest = start;
        for i in (start..self.indices.len()).step_by(3) {
            let a = self.vertices[self.indices[i] as usize].p;
            let b = self.vertices[self.indices[i + 1] as usize].p;
            let c = self.vertices[self.indices[i + 2] as usize].p;
            if a != b && a != c && b != c {
                self.indices.copy_within(i..i + 3, dest);
                dest += 3;
            }
        }
        self.indices.truncate(dest);
    }

    fn lathe(&mut self, profile: &[Vec2], segments: usize) -> Result<()> {
        for edge in profile.windows(2) {
            let (a, b) = (edge[0], edge[1]);
            ensure!(
                a.x >= 0. && b.x >= 0. && a != b,
                "Use distinct points and non-negative radii"
            );
            let n = Vec2::new(b.y - a.y, a.x - b.x).normalize();
            self.revolve(segments, 1, |t| (a.lerp(b, t), n));
        }
        Ok(())
    }

    fn tube(
        &mut self,
        points: &[Vec3],
        radius: f32,
        segments: usize,
        caps: bool,
        bend: f32,
    ) -> Result<()> {
        let path = sweep::path(points, bend, false)?;
        let mut axes = Vec::new();
        let mut u = Vec3::ZERO;
        for &(_, tangent) in &path {
            u = (u - tangent * u.dot(tangent))
                .try_normalize()
                .unwrap_or_else(|| tangent.any_orthonormal_vector());
            axes.push((u, tangent.cross(u)));
        }
        self.grid(segments + 1, path.len(), |i, j| {
            let u = i as f32 / segments as f32;
            let (sin, cos) = (u.fract() * TAU).sin_cos();
            let (a, b) = axes[j];
            let n = cos * a + sin * b;
            Vertex {
                p: path[j].0 + radius * n,
                n,
                uv: Vec2::new(u, j as f32 / (path.len() - 1) as f32),
            }
        });
        if caps {
            for j in [0, path.len() - 1] {
                let (a, b) = axes[j];
                let n = if j == 0 { b.cross(a) } else { a.cross(b) };
                let center = self.vertices.len() as u32;
                self.vertices.push(Vertex {
                    p: path[j].0,
                    n,
                    uv: Vec2::splat(0.5),
                });
                for i in 0..segments {
                    let p = self.vertices[j * (segments + 1) + i].p;
                    let delta = (p - path[j].0) * (0.5 / radius);
                    let uv = Vec2::new(delta.dot(a), delta.dot(b)) + Vec2::splat(0.5);
                    self.vertices.push(Vertex { p, n, uv });
                    let cur = center + 1 + i as u32;
                    let next = center + 1 + ((i + 1) % segments) as u32;
                    self.indices.extend(if j == 0 {
                        [center, next, cur]
                    } else {
                        [center, cur, next]
                    });
                }
            }
        }
        Ok(())
    }

    // GLB interpolates UVs affinely within each triangle. Subdivide the
    // projective map for playback, sharing one topology across all poses.
    fn pin(&mut self, [w, h]: [f64; 2], frames: &[[[f64; 2]; 4]]) -> Result<()> {
        const N: usize = 12;
        const ROW: usize = N + 1;
        ensure!(!frames.is_empty(), "A plane needs at least one frame");
        self.authored_uv = true;
        self.indices.resize(6 * N * N, 0);
        let mut points = Vec::with_capacity(ROW * ROW);
        for corners in frames {
            let map = crate::projection::Projection::from_corners(corners.as_flattened())?;
            points.clear();
            for j in 0..ROW {
                for i in 0..ROW {
                    let [x, y] = map.point(i as f64 / N as f64, 1. - j as f64 / N as f64);
                    points.push(glam::DVec3::new(x - w * 0.5, h * 0.5 - y, 0.));
                }
            }
            let mut pose = Mesh::default();
            pose.vertices.reserve(points.len());
            let used = crate::patch::tessellate(
                &points,
                [N, N, ROW, ROW, 0],
                &mut self.indices,
                |_, p, n, uv| pose.vertices.push(Vertex { p, n, uv }),
            );
            ensure!(used as usize == self.indices.len(), "Degenerate plane");
            pose.normals(false)?;
            if self.vertices.is_empty() {
                self.vertices = pose.vertices;
            } else {
                self.targets.push(Target(pose.vertices));
            }
        }
        Ok(())
    }

    fn grid(&mut self, w: usize, h: usize, mut vertex: impl FnMut(usize, usize) -> Vertex) {
        let start = self.vertices.len() as u32;
        for y in 0..h {
            for x in 0..w {
                self.vertices.push(vertex(x, y));
                if x + 1 < w && y + 1 < h {
                    let i = start + (y * w + x) as u32;
                    let j = i + w as u32;
                    self.indices.extend([i, i + 1, j, j, i + 1, j + 1]);
                }
            }
        }
    }

    fn cuboid(&mut self, half: Vec3) {
        for axis in 0..3 {
            let u = (axis + 1) % 3;
            let v = (axis + 2) % 3;
            for sign in [-1., 1.] {
                let mut n = Vec3::ZERO;
                n[axis] = sign;
                self.grid(2, 2, |i, j| {
                    let uv = Vec2::new(i as f32, 1. - j as f32);
                    let mut p = n * half;
                    p[u] = (2. * uv.x - 1.) * half[u] * sign;
                    p[v] = (1. - 2. * uv.y) * half[v];
                    Vertex { p, n, uv }
                });
            }
        }
    }
}
