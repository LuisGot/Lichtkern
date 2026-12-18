use crate::compiler::mesh::{Mesh, TypeSize, Vertex};
use anyhow::{Context, Result, ensure};
use fontdb::{Database, Family, Query, Weight};
use glam::{Vec2, Vec3};
use lyon_extra::parser::{ParserOptions, PathParser, Source};
use lyon_tessellation::{
    BuffersBuilder, FillOptions, FillRule, FillTessellator, FillVertex, LineCap, LineJoin,
    StrokeOptions, StrokeTessellator, StrokeVertex, VertexBuffers,
    math::{Point, Transform, point},
    path::{Path, path::Builder},
};
use rustybuzz::{
    Face, UnicodeBuffer,
    ttf_parser::{GlyphId, OutlineBuilder},
};
use std::{collections::BTreeMap, sync::LazyLock};

static FONTS: LazyLock<Database> = LazyLock::new(|| {
    let mut db = Database::new();
    db.load_system_fonts();
    db
});

struct Outline {
    path: Builder,
    offset: Vec2,
    scale: f32,
}

impl Outline {
    fn at(&self, x: f32, y: f32) -> Point {
        let p = self.offset + Vec2::new(x, y) * self.scale;
        point(p.x, p.y)
    }
}

impl OutlineBuilder for Outline {
    fn move_to(&mut self, x: f32, y: f32) {
        self.path.begin(self.at(x, y));
    }
    fn line_to(&mut self, x: f32, y: f32) {
        self.path.line_to(self.at(x, y));
    }
    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        self.path
            .quadratic_bezier_to(self.at(x1, y1), self.at(x, y));
    }
    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        self.path
            .cubic_bezier_to(self.at(x1, y1), self.at(x2, y2), self.at(x, y));
    }
    fn close(&mut self) {
        self.path.end(true);
    }
}

fn typeface(
    font: Option<&[String]>,
    weight: u16,
    shape: impl Fn(&[u8], u32) -> Result<Path>,
) -> Result<Path> {
    let query = |families: &[Family]| {
        FONTS.query(&Query {
            families,
            weight: Weight(weight),
            ..Default::default()
        })
    };
    let from_db = |id| {
        FONTS
            .with_face_data(id, &shape)
            .context("Font file missing")?
    };
    if let Some(names) = font {
        for name in names {
            if std::path::Path::new(name).is_absolute() && std::path::Path::new(name).is_file() {
                return shape(&std::fs::read(name)?, 0);
            }
            if let Some(id) = query(&[Family::Name(name)]) {
                return from_db(id);
            }
        }
        anyhow::bail!(
            "Font {} unavailable. Supply a local file or a list of installed alternatives",
            names.join(", ")
        );
    }
    let id = query(&[
        Family::SansSerif,
        Family::Name("Helvetica Neue"),
        Family::Name("Liberation Sans"),
        Family::Name("DejaVu Sans"),
    ])
    .context("Font sans-serif unavailable. Set font to a local font file")?;
    from_db(id)
}

impl Mesh {
    pub fn stroke(&mut self, points: &[Vec2], width: f32, closed: bool) -> Result<()> {
        ensure!(
            width > 0. && points.len() >= if closed { 3 } else { 2 },
            "Give the stroke a positive width and enough points"
        );
        let mut path = Path::builder();
        path.begin(point(points[0].x, points[0].y));
        for v in &points[1..] {
            path.line_to(point(v.x, v.y));
        }
        path.end(closed);
        self.stroke_path(path.build(), width, 0.)
    }

    pub fn path(&mut self, data: &str, stroke: Option<f32>, depth: f32) -> Result<()> {
        let mut path = Path::builder();
        PathParser::new().parse(
            &ParserOptions::DEFAULT,
            &mut Source::new(data.chars()),
            &mut path,
        )?;
        let path = path.build().transformed(&Transform::scale(1., -1.));
        if let Some(width) = stroke {
            self.stroke_path(path, width, depth)?;
        } else {
            use lyon_tessellation::{
                math::Box2D,
                path::Event::{Cubic, Quadratic},
            };
            let bounds = Box2D::from_points(path.iter().flat_map(|e| match e {
                Cubic {
                    ctrl1, ctrl2, to, ..
                } => [ctrl1, ctrl2, to],
                Quadratic { ctrl, to, .. } => [ctrl, to, to],
                _ => [e.to(); 3],
            }));
            let tolerance = (bounds.width().max(bounds.height()) * 0.00015).max(1e-6);
            self.extrude(path, depth, tolerance, false)?;
        }
        self.planar_uv();
        Ok(())
    }

    fn stroke_path(&mut self, path: Path, width: f32, depth: f32) -> Result<()> {
        ensure!(
            width > 0. && depth >= 0.,
            "Use positive stroke width and non-negative depth"
        );
        let mut faces = VertexBuffers::<Vec2, u32>::new();
        StrokeTessellator::new().tessellate_path(
            &path,
            &StrokeOptions::default()
                .with_line_cap(LineCap::Round)
                .with_line_join(LineJoin::Round)
                .with_line_width(width)
                .with_tolerance(width * 0.008),
            &mut BuffersBuilder::new(&mut faces, |v: StrokeVertex| {
                Vec2::from_array(v.position().to_array())
            }),
        )?;
        self.faces(faces, depth, false)
    }

    pub fn polygon(&mut self, points: &[Vec2], depth: f32, smooth: bool) -> Result<()> {
        ensure!(points.len() >= 3, "Polygon needs three or more points");
        let mut path = Path::builder();
        path.begin(point(points[0].x, points[0].y));
        for v in &points[1..] {
            path.line_to(point(v.x, v.y));
        }
        path.end(true);
        self.extrude(path.build(), depth, 0.01, smooth)?;
        self.planar_uv();
        Ok(())
    }

    fn planar_uv(&mut self) {
        let points = self.vertices.iter().map(|v| v.p.truncate());
        let low = points.clone().fold(Vec2::splat(f32::INFINITY), Vec2::min);
        let high = points.fold(Vec2::splat(f32::NEG_INFINITY), Vec2::max);
        for vertex in &mut self.vertices {
            vertex.uv = (vertex.p.truncate() - low) / (high - low);
            vertex.uv.y = 1. - vertex.uv.y;
        }
    }

    pub fn text(
        &mut self,
        content: &str,
        target: TypeSize,
        depth: f32,
        font: Option<&[String]>,
        weight: u16,
        tracking: f32,
    ) -> Result<()> {
        let size = match target {
            TypeSize::Em(em) => em,
            TypeSize::Fit(dim) => dim.y,
        };
        ensure!(
            size > 0. && (1..=1000).contains(&weight),
            "Use a positive type size and a weight of 1–1000"
        );
        let shape = |bytes: &[u8], index: u32| -> Result<Path> {
            let face = Face::from_slice(bytes, index).context("Cannot read font")?;
            let scale = size / face.units_per_em() as f32;
            let mut outline = Outline {
                path: Path::builder(),
                offset: Vec2::ZERO,
                scale,
            };
            for (row, line) in content.lines().enumerate() {
                let mut buffer = UnicodeBuffer::new();
                buffer.push_str(line);
                buffer.guess_segment_properties();
                let run = rustybuzz::shape(&face, &[], buffer);
                let mut pen = Vec2::new(0., -1.2 * size * row as f32);
                for (glyph, pos) in run.glyph_infos().iter().zip(run.glyph_positions()) {
                    ensure!(
                        glyph.glyph_id != 0,
                        "Font has no glyph for part of {line:?}"
                    );
                    outline.offset =
                        pen + Vec2::new(pos.x_offset as f32, pos.y_offset as f32) * scale;
                    face.outline_glyph(GlyphId(glyph.glyph_id as u16), &mut outline);
                    pen.x += pos.x_advance as f32 * scale + tracking;
                    pen.y += pos.y_advance as f32 * scale;
                }
            }
            Ok(outline.path.build())
        };
        let path = typeface(font, weight, shape)?;
        self.extrude(path, depth, size * 0.0007, false)?;
        let mut min = Vec3::splat(f32::INFINITY);
        let mut max = -min;
        for v in &self.vertices {
            min = min.min(v.p);
            max = max.max(v.p);
        }
        let center = (max + min) * 0.5;
        let scale = match target {
            TypeSize::Em(_) => Vec3::ONE,
            TypeSize::Fit(dim) => {
                let extent = (max - min).truncate();
                ensure!(
                    dim.min_element() > 0. && extent.min_element() > 0.,
                    "Use positive text dimensions"
                );
                (dim / extent).extend(1.)
            }
        };
        for v in &mut self.vertices {
            v.p = (v.p - center) * scale;
            if scale != Vec3::ONE {
                v.n = (v.n / scale).normalize_or_zero();
            }
        }
        Ok(())
    }

    fn extrude(&mut self, path: Path, depth: f32, tolerance: f32, smooth: bool) -> Result<()> {
        ensure!(depth >= 0., "Depth cannot be negative");
        let mut faces = VertexBuffers::<Vec2, u32>::new();
        FillTessellator::new().tessellate_path(
            &path,
            &FillOptions::default()
                .with_fill_rule(FillRule::NonZero)
                .with_tolerance(tolerance),
            &mut BuffersBuilder::new(&mut faces, |v: FillVertex| {
                Vec2::from_array(v.position().to_array())
            }),
        )?;
        self.faces(faces, depth, smooth)
    }

    fn faces(&mut self, faces: VertexBuffers<Vec2, u32>, depth: f32, smooth: bool) -> Result<()> {
        ensure!(!faces.indices.is_empty(), "Empty outline");
        let h = depth * 0.5;
        let count = faces.vertices.len() as u32;
        let mut edges = BTreeMap::new();
        for sign in [1., -1.] {
            if h == 0. && sign < 0. {
                break;
            }
            for p in &faces.vertices {
                self.vertices.push(Vertex {
                    p: p.extend(sign * h),
                    n: Vec3::Z * sign,
                    uv: *p,
                });
            }
        }
        let vertex = |i: u32| faces.vertices[i as usize];
        for &[a, mut b, mut c] in faces.indices.as_chunks::<3>().0 {
            if (vertex(b) - vertex(a)).perp_dot(vertex(c) - vertex(a)) < 0. {
                std::mem::swap(&mut b, &mut c)
            }
            self.indices.extend([a, b, c]);
            if h > 0. {
                self.indices.extend([a + count, c + count, b + count]);
                for (u, v) in [(a, b), (b, c), (c, a)] {
                    if edges.remove(&(v, u)).is_none() {
                        edges.insert((u, v), ());
                    }
                }
            }
        }
        // Smooth the walls of a curved outline only. Weight by edge length so
        // the normals along a straight section stay tangent to its fillet.
        let normal = |u, v| {
            let edge = vertex(v) - vertex(u);
            Vec3::new(edge.y, -edge.x, 0.)
        };
        let mut walls = Vec::new();
        if smooth && h > 0. {
            walls.resize(count as usize, Vec3::ZERO);
            for &(u, v) in edges.keys() {
                let n = normal(u, v);
                walls[u as usize] += n;
                walls[v as usize] += n;
            }
        }
        for (u, v) in edges.into_keys() {
            let Some(n) = normal(u, v).try_normalize() else {
                continue;
            };
            let i = self.vertices.len() as u32;
            for (index, z) in [(u, -h), (v, -h), (v, h), (u, h)] {
                let p = vertex(index).extend(z);
                self.vertices.push(Vertex {
                    p,
                    n: if smooth {
                        walls[index as usize].normalize_or(n)
                    } else {
                        n
                    },
                    uv: p.truncate(),
                });
            }
            self.indices.extend([i, i + 1, i + 2, i, i + 2, i + 3]);
        }
        Ok(())
    }
}
