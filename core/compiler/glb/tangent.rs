use crate::compiler::mesh::{Mesh, Vertex};
use anyhow::Result;
use bevy_mikktspace::{Geometry, TangentSpace};
use glam::Vec4;
use std::collections::HashMap;

struct Faces<'a> {
    vertices: &'a [Vertex],
    indices: &'a [u32],
    directions: Vec<Vec4>,
}

impl Faces<'_> {
    fn vertex(&self, face: usize, corner: usize) -> Vertex {
        self.vertices[self.indices[3 * face + corner] as usize]
    }
}

impl Geometry for Faces<'_> {
    fn num_faces(&self) -> usize {
        self.indices.len() / 3
    }
    fn num_vertices_of_face(&self, _: usize) -> usize {
        3
    }
    fn position(&self, f: usize, c: usize) -> [f32; 3] {
        self.vertex(f, c).p.to_array()
    }
    fn normal(&self, f: usize, c: usize) -> [f32; 3] {
        self.vertex(f, c).n.to_array()
    }
    fn tex_coord(&self, f: usize, c: usize) -> [f32; 2] {
        self.vertex(f, c).uv.to_array()
    }
    fn set_tangent(&mut self, t: Option<TangentSpace>, f: usize, c: usize) {
        let n = self.vertex(f, c).n;
        let v = t.map_or(Vec4::ZERO, |v| Vec4::from_array(v.tangent_encoded()));
        self.directions[3 * f + c] = if v.truncate().is_normalized() {
            v
        } else {
            n.any_orthonormal_vector().extend(1.)
        };
    }
}

pub fn directions(vertices: &[Vertex], indices: &[u32]) -> Result<Vec<Vec4>> {
    let mut faces = Faces {
        vertices,
        indices,
        directions: vec![Vec4::ZERO; indices.len()],
    };
    bevy_mikktspace::generate_tangents(&mut faces)?;
    Ok(faces.directions)
}

// MikkTSpace works on face corners. Keep vertices on opposite sides of a
// mirrored seam separate even when their position, normal and UV agree.
pub struct Basis {
    pub corners: Vec<usize>,
    pub tangents: Vec<Vec4>,
    pub indices: Vec<u32>,
}

impl Basis {
    pub fn new(mesh: &Mesh) -> Result<Self> {
        let mut corners = Vec::new();
        let mut tangents = Vec::new();
        let mut shared = HashMap::new();
        let indices = directions(&mesh.vertices, &mesh.indices)?
            .into_iter()
            .enumerate()
            .map(|(i, t)| {
                let key = (mesh.indices[i], t.to_array().map(f32::to_bits));
                *shared.entry(key).or_insert_with(|| {
                    corners.push(i);
                    tangents.push(t);
                    (tangents.len() - 1) as u32
                })
            })
            .collect();
        Ok(Self {
            corners,
            tangents,
            indices,
        })
    }
}
