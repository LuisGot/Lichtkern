use super::{Body, Corner, unit};
use crate::{Result, invalid};
use glam::DVec3;
use std::{borrow::Cow, collections::HashMap};

// Offset the uncut surface first. Each subsequent cut interpolates both
// sides at the same parameter, keeping adjacent inner contours coincident.
pub(super) fn offset(source: &mut [Vec<Corner>], thickness: f64) -> Result<()> {
    let key = |v: &Corner| {
        v.p.to_array()
            .map(|x| if x == 0. { 0 } else { x.to_bits() })
    };
    let mut normals = HashMap::new();
    for v in source.iter().flatten() {
        *normals.entry(key(v)).or_insert(DVec3::ZERO) += v.n;
    }
    for v in source.iter_mut().flatten() {
        let n = unit(normals[&key(v)]);
        if !n.is_finite() {
            return Err(invalid(
                "Use a consistently oriented sheet with smooth normals",
            ));
        }
        v.back = v.p - n * thickness;
    }
    Ok(())
}

fn root(owner: &mut [usize], mut i: usize) -> usize {
    while owner[i] != i {
        owner[i] = owner[owner[i]];
        i = owner[i];
    }
    i
}

// A curved sheet can enter one cell more than once. Join only faces
// sharing an edge. Unpaired edges become the thickness of the rim.
pub(super) fn close(faces: Body<'_>, ratio: f64, eps: f64) -> Vec<Body<'static>> {
    let sheet = ratio == 0.;
    let mut owner = (0..faces.len()).collect::<Vec<_>>();
    let mut edges = HashMap::new();
    let mut rim = Vec::new();
    let key = |p: DVec3| p.to_array().map(|x| (x / eps + 0.5).floor() as i64);
    for (id, face) in faces.iter().enumerate() {
        let mut start = key(face[0].p);
        for (i, &a) in face.iter().enumerate() {
            let b = face[(i + 1) % face.len()];
            let end = key(b.p);
            if let Some((pos, other)) = edges.remove(&(end, start)) {
                rim[pos] = None;
                if sheet {
                    let j = root(&mut owner, other);
                    owner[j] = root(&mut owner, id);
                }
            } else {
                edges.insert((start, end), (rim.len(), id));
                rim.push(Some((id, a, b)));
            }
            start = end;
        }
    }

    let inner = |v: &Corner| if sheet { v.back } else { v.p * ratio };
    let mut groups = Vec::<Body<'static>>::new();
    let mut ids = vec![usize::MAX; faces.len()];
    let mut group = Vec::with_capacity(faces.len());
    for (id, face) in faces.into_iter().enumerate() {
        let r = if sheet { root(&mut owner, id) } else { 0 };
        if ids[r] == usize::MAX {
            ids[r] = groups.len();
            groups.push(Vec::new());
        }
        group.push(ids[r]);
        let back = face
            .iter()
            .rev()
            .map(|v| Corner {
                p: inner(v),
                n: -v.n,
                uv: [0., 1.],
                ..Default::default()
            })
            .collect();
        groups[ids[r]].extend([Cow::Owned(face.into_owned()), Cow::Owned(back)]);
    }
    // Preserve geometric traversal order independently of the hash seed.
    for (id, a, b) in rim.into_iter().flatten() {
        let d = if sheet { inner(&a) - a.p } else { -b.p };
        let n = unit((a.p - b.p).cross(d));
        let wall = [b.p, a.p, inner(&a), inner(&b)]
            .into_iter()
            .enumerate()
            .map(|(i, p)| Corner {
                p,
                n,
                uv: [1., if i < 2 { 0. } else { 1. }],
                ..Default::default()
            })
            .collect();
        groups[group[id]].push(Cow::Owned(wall));
    }
    groups
}
