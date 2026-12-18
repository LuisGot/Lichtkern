use crate::compiler::{Request, scene::Scene};
use anyhow::{Result, ensure};
use glam::{Vec2, Vec3, Vec4, Vec4Swizzles};
use serde_json::{Value, json};

#[derive(Clone, Copy)]
struct Pick {
    at: [u32; 2],
}

struct Ray {
    grid: f32,
    start: Vec3,
    direction: Vec3,
    view: glam::Mat4,
    half: Vec2,
    pixel: Vec2,
    pad: f32,
    sides: Vec4,
}

impl Ray {
    // Reject whole meshes before interpolating morphs or visiting triangles.
    fn overlaps(&self, mat: glam::Mat4, min: Vec3, max: Vec3) -> bool {
        let c = mat.transform_point3((min + max) * 0.5);
        let half = (max - min) * 0.5;
        let e = mat.x_axis.truncate().abs() * half.x
            + mat.y_axis.truncate().abs() * half.y
            + mat.z_axis.truncate().abs() * half.z;
        // A vertex within half a subpixel of the sample may round onto it.
        let w = self.view.row(3);
        let far = w.dot(c.extend(1.)) + w.truncate().abs().dot(e);
        let e = e + 1e-5 * (e + c.abs() + self.start.abs()) + self.pad * far.max(0.);
        let delta = c - self.start;
        let mut lo = 0.0f32;
        let mut hi = f32::INFINITY;
        for i in 0..3 {
            if self.direction[i] == 0.0 {
                if delta[i].abs() > e[i] {
                    return false;
                }
                continue;
            }
            let a = (delta[i] - e[i]) / self.direction[i];
            let b = (delta[i] + e[i]) / self.direction[i];
            lo = lo.max(a.min(b));
            hi = hi.min(a.max(b));
        }
        hi >= lo
    }

    // Cull with homogeneous edge planes before projecting triangles. Each bit
    // is set when the vertex lies outside one edge of the sample.
    fn outside(&self, world: Vec3) -> u8 {
        let p = self.view * world.extend(1.);
        Vec4::new(p.x, p.y, -p.x, -p.y)
            .cmplt(self.sides * p.w)
            .bitmask() as u8
    }

    // Round to a 1/256-pixel grid for edge coverage. A shared
    // horizontal or vertical boundary belongs to its bottom or right part.
    fn covered(&self, face: [Vec3; 3]) -> Option<(f32, Vec3)> {
        let v = face.map(|p| self.view * p.extend(1.));
        if v.iter().any(|q| q.w <= 0. || q.w < q.z) {
            // A face crossing the near plane cannot be projected as a triangle.
            return self.intersection(face);
        }
        let [a, b, c] = v.map(|q| {
            let at = (q.xy() / q.w * Vec2::new(1., -1.) + 1.) * self.half;
            let q = at * self.grid;
            let at = q.round();
            at / self.grid - self.pixel
        });
        let edges = Vec3::new(b.perp_dot(c), c.perp_dot(a), a.perp_dot(b));
        let area = edges.element_sum();
        if area == 0. || (edges * area).min_element() < 0. {
            return None;
        }
        let top_left = |dir: Vec2| {
            let d = dir * area.signum();
            d.y < 0. || (d.y == 0. && d.x > 0.)
        };
        if (edges.x == 0. && !top_left(c - b))
            || (edges.y == 0. && !top_left(a - c))
            || (edges.z == 0. && !top_left(b - a))
        {
            return None;
        }
        let weights = edges / Vec3::new(v[0].w, v[1].w, v[2].w);
        let w = weights / weights.element_sum();
        let p = face[0] * w.x + face[1] * w.y + face[2] * w.z;
        Some(((p - self.start).dot(self.direction), w))
    }

    // Möller–Trumbore, accepting either winding. Measure from the near plane.
    fn intersection(&self, [a, b, c]: [Vec3; 3]) -> Option<(f32, Vec3)> {
        let ab = b - a;
        let ac = c - a;
        let p = self.direction.cross(ac);
        let det = ab.dot(p);
        if det == 0. {
            return None;
        }
        let offset = self.start - a;
        let q = offset.cross(ab);
        let u = offset.dot(p) / det;
        let v = self.direction.dot(q) / det;
        let t = ac.dot(q) / det;
        (u >= -1e-6 && v >= -1e-6 && u + v <= 1.000001 && t >= 0.)
            .then_some((t, Vec3::new(1. - u - v, u, v)))
    }
}

// The fragment sampler is bilinear and clamps at the edge.
fn alpha(image: &image::RgbaImage, uv: Vec2) -> f32 {
    let (width, height) = image.dimensions();
    let size = Vec2::new(width as f32, height as f32);
    let at = (uv * size - 0.5).clamp(Vec2::ZERO, size - 1.);
    let [x, y] = at.as_uvec2().to_array();
    let sample =
        |i: u32, j: u32| f32::from(image.get_pixel(i.min(width - 1), j.min(height - 1))[3]);
    let row = |j| sample(x, j) + (sample(x + 1, j) - sample(x, j)) * at.fract().x;
    (row(y) + (row(y + 1) - row(y)) * at.fract().y) / 255.
}

// The low 24 bits of multiplication by an odd number permute the RGB codes.
// Zero is reserved for the background.
pub(crate) fn id_rgb(index: usize) -> [u8; 3] {
    let [r, g, b, _] = (index as u32 + 1).wrapping_mul(2654435761).to_le_bytes();
    [r, g, b]
}

impl Scene {
    fn inspection_unit(&self) -> Value {
        if self.settings.flat {
            json!("px")
        } else {
            json!(self.settings.unit)
        }
    }

    pub fn inspect(&self, request: &Request) -> Result<Value> {
        let size = request.size.unwrap_or(self.settings.size);
        let frame = request.frame;
        let time = frame as f32 / self.settings.fps;
        let bounds = self.envelope();
        let view = self.frame(bounds, size, time)?.with_view(
            bounds,
            request
                .view
                .unwrap_or(crate::compiler::camera::View::Camera),
        );
        let pick = request.pick.map(|at| Pick { at });
        let mut info = self.inspect_at(pick, size, frame, &view, request.find.as_deref())?;
        info["camera"] = json!(view.pose(self));
        Ok(info)
    }

    fn inspect_at(
        &self,
        pick: Option<Pick>,
        size: [u32; 2],
        frame: u32,
        view: &crate::compiler::camera::Frame,
        find: Option<&str>,
    ) -> Result<Value> {
        let find = find.map(str::to_lowercase);
        let [w, h] = size;
        let canvas = Vec2::new(w as f32, h as f32);
        let time = view.eye.w;
        let flip = Vec2::new(1., -1.);
        let ray = if let Some(Pick { at: [x, y] }) = pick {
            let grid = 256.;
            ensure!(x < w && y < h, "Picked pixel lies outside the canvas");
            let pixel = Vec2::new(x as f32, y as f32) + 0.5;
            let uv = (pixel / canvas * 2. - 1.) * flip;
            let start = view.inverse.project_point3(uv.extend(1.));
            // The perspective far plane is at infinity (w = 0). Subtracting
            // two nearby unprojected points loses small features far from the origin.
            let far = view.inverse * uv.extend(0.).extend(1.);
            let direction = (far.truncate() - start * far.w).normalize();
            let margin = 2. / grid;
            Some(Ray {
                grid,
                start,
                direction,
                view: view.view_proj,
                half: canvas * 0.5,
                pixel,
                sides: Vec4::new(uv.x, uv.y, -uv.x, -uv.y)
                    - (margin / canvas.min_element() + 4. * f32::EPSILON),
                pad: margin / (canvas.y * view.view_proj.row(1).truncate().length()),
            })
        } else {
            None
        };
        let mut parts = vec![];
        let mut outside = Vec::new();
        let mut intersections = Vec::new();
        let mut triangles = 0;
        'parts: for (index, (part, mat)) in self
            .parts
            .iter()
            .zip(self.matrices(time, false))
            .enumerate()
        {
            if mat.w_axis.w == 0.
                || find
                    .as_ref()
                    .is_some_and(|query| !part.path.to_lowercase().contains(query))
            {
                continue;
            }
            let Some(id) = part.mesh else { continue };
            let mesh = &self.meshes[id];
            if ray
                .as_ref()
                .is_some_and(|r| !r.overlaps(mat, mesh.min, mesh.max))
            {
                continue;
            }
            let vertices = mesh.at(part.transform.morph.at(time));
            let faces = mesh.indices.as_chunks::<3>().0;
            let world = |i: u32| mat.transform_point3(vertices[i as usize].p);
            intersections.clear();
            if let Some(ray) = &ray {
                let material = &part.material;
                let opacity = material.opacity.at(time);
                if opacity <= 0. {
                    continue;
                }
                let mut distance = f32::INFINITY;
                let mut map = None;
                outside.clear();
                outside.extend(
                    vertices
                        .iter()
                        .map(|v| ray.outside(mat.transform_point3(v.p))),
                );
                for &face in faces {
                    let [a, b, c] = face.map(|i| outside[i as usize]);
                    if a & b & c != 0 {
                        continue;
                    }
                    let points = face.map(world);
                    let sample = ray.covered(points);
                    let Some((t, w)) = sample else {
                        continue;
                    };
                    if t >= distance {
                        continue;
                    }
                    let [a, b, c] = face.map(|i| vertices[i as usize]);
                    let uv = w.x * a.uv + w.y * b.uv + w.z * c.uv;
                    if part.map > 0 && map.is_none() {
                        let id = part.map - 1;
                        if self.maps[id].has_alpha() {
                            let Some(image) = self.maps[id].pixels(time)? else {
                                continue 'parts;
                            };
                            map = Some(image);
                        }
                    }
                    let opacity = opacity
                        * match &map {
                            Some(surface) => alpha(surface, uv),
                            None => 1.,
                        };
                    if opacity <= 0. {
                        continue;
                    }
                    let n = w.x * a.n + w.y * b.n + w.z * c.n;
                    intersections.clear();
                    distance = t;
                    intersections.push((t, Some((uv, n, opacity))));
                }
                if intersections.is_empty() {
                    continue;
                }
            } else {
                intersections.push((f32::INFINITY, None));
            }
            let mut min = Vec3::splat(f32::INFINITY);
            let mut max = -min;
            let mut low = Vec2::splat(f32::INFINITY);
            let mut high = -low;
            let mut clipped = false;
            let mut in_front = false;
            let mut include = |p: Vec4| {
                let pixel = (p.xy() / p.w * flip + 1.) * 0.5 * canvas;
                low = low.min(pixel);
                high = high.max(pixel);
            };
            for v in vertices.iter() {
                let p = mat.transform_point3(v.p);
                min = min.min(p);
                max = max.max(p);
                let clip = view.view_proj * p.extend(1.);
                if clip.w >= clip.z {
                    in_front = true;
                    include(clip)
                } else {
                    clipped = true
                }
            }
            // Triangles crossing the near plane may cover the whole frame.
            if clipped && in_front {
                for face in faces {
                    let [a, b, c] = face.map(|i| view.view_proj * world(i).extend(1.));
                    for (p, q) in [(a, b), (b, c), (c, a)] {
                        let dp = p.w - p.z;
                        let dq = q.w - q.z;
                        if (dp < 0.) != (dq < 0.) {
                            include(p.lerp(q, dp / (dp - dq)))
                        }
                    }
                }
            }
            let framing = if high.min_element() <= 0. || (canvas - low).min_element() <= 0. {
                "outside"
            } else if clipped
                || low.min_element() < -0.001
                || (canvas - high).min_element() < -0.001
            {
                "cropped"
            } else {
                "inside"
            };
            let pixels = low
                .is_finite()
                .then(|| [low.x, low.y, high.x, high.y].map(|v| v.round() as i32));
            triangles += faces.len();
            for &(distance, hit) in &intersections {
                let mut info = json!({"path":part.path,"source":part.source,"idRgb":id_rgb(index),"min":min,"max":max,"pixels":pixels,
                "framing":framing,"triangles":faces.len()});
                if let (Some(ray), Some((uv, n, _))) = (&ray, hit) {
                    let normal = mat
                        .inverse()
                        .transpose()
                        .transform_vector3(n)
                        .normalize_or_zero();
                    let hit = ray.start + ray.direction * distance;
                    let forward = (view.focus - view.eye).truncate().normalize();
                    let depth = (hit - view.eye.truncate()).dot(forward);
                    let projection = view.view_proj.transpose().y_axis.truncate().length();
                    let blur = if view.ortho > 0. {
                        0.
                    } else {
                        view.lens.x
                            * projection
                            * canvas.y
                            * 0.5
                            * (1. / depth - 1. / view.lens.y).abs()
                    };
                    info["depth"] = json!(depth);
                    info["blurDiameterPx"] = json!(blur);
                    info["hit"] = json!(hit);
                    info["normal"] = json!(normal);
                    info["uv"] = json!(uv);
                }
                if find.is_some() || hit.is_some() {
                    // Placement changes the coordinates inside the group. A patch
                    // still uses the units of the model that declared this part.
                    let unit = std::iter::successors(part.parent, |&i| self.parts[i].parent)
                        .find_map(|i| self.parts[i].unit)
                        .map_or_else(|| self.inspection_unit(), |u| json!(u));
                    info["unit"] = self.inspection_unit();
                    let t = &part.transform;
                    let [x, y, z, rx, ry, rz] = t.pose().map(|v| v.at(time));
                    info["local"] = json!({"unit":unit,"x":x,"y":y,"z":z,"rx":rx,"ry":ry,"rz":rz,"scale":t.scale(time),"morph":t.morph.at(time)});
                    if let Some(sites) = &part.overrides {
                        info["overrides"] = json!(sites);
                    }
                    let m = &part.material;
                    let opacity = hit.map_or_else(|| m.opacity.at(time), |h| h.2);
                    info["material"] = json!({"color":m.pigment(part.map),
                    "metallic":m.metallic.at(time),"roughness":m.roughness.at(time),
                    "emission":m.emission.at(time),"opacity":opacity ,"unlit":m.unlit});
                    if part.normal_map > 0 {
                        info["material"]["normalMap"] = json!(true);
                    }
                    if part.orm_map > 0 {
                        info["material"]["ormMap"] = json!(true);
                    }
                    if m.coat > 0. {
                        info["material"]["coat"] = json!(m.coat);
                        info["material"]["coatRoughness"] = json!(m.coat_roughness);
                    }
                    if m.transmission > 0. {
                        info["material"]["transmission"] = json!(m.transmission);
                        info["material"]["ior"] = json!(m.ior);
                        info["material"]["thickness"] = json!(m.depth(mesh));
                    }
                }
                parts.push((distance, info));
            }
        }
        if ray.is_some() {
            if self.settings.flat {
                parts.reverse();
            } else {
                parts.sort_by(|a, b| a.0.total_cmp(&b.0));
            }
        }
        let parts = parts.into_iter().map(|(_, info)| info).collect::<Vec<_>>();
        Ok(
            json!({"unit":self.inspection_unit(),"size":size,"fps":self.settings.fps,"frame":frame,
            "frames": self.frames,"meshes":self.meshes.len(),"triangles":triangles,"parts":parts}),
        )
    }
}
