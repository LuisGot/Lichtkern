use super::{Mesh, Vertex};
use anyhow::{Result, ensure};
use glam::{Quat, Vec2, Vec3};
use std::f32::consts::PI;

// A rail and a turned profile are both polylines with optional circular fillets.
// Carry exact tangents through a bend so a long straight never flattens its end.
pub(super) fn path(points: &[Vec3], radius: f32, closed: bool) -> Result<Vec<(Vec3, Vec3)>> {
    let n = points.len();
    ensure!(n >= if closed { 3 } else { 2 }, "Too few points for a path");
    ensure!(radius >= 0., "Use a non-negative corner radius");
    let mut out = Vec::new();
    let mut cuts = Vec::with_capacity(n);
    for (i, &p) in points.iter().enumerate() {
        let start = !closed && i == 0;
        let end = !closed && i + 1 == n;
        let prev = if start { p } else { points[(i + n - 1) % n] };
        let next = if end { p } else { points[(i + 1) % n] };
        ensure!(
            (start || p != prev) && (end || p != next),
            "Repeated point at {i}"
        );
        let tangent = (next - prev)
            .try_normalize()
            .ok_or_else(|| anyhow::anyhow!("Invalid turn at point {i}"))?;
        let a = (p - prev).normalize_or_zero();
        let b = (next - p).normalize_or_zero();
        if radius == 0. || start || end || a.dot(b) > 0.999999 {
            out.push((p, tangent));
            cuts.push(0.);
            continue;
        }
        let axis = a
            .cross(b)
            .try_normalize()
            .ok_or_else(|| anyhow::anyhow!("Invalid bend at {i}"))?;
        let angle = a.angle_between(b);
        let cut = radius * (angle * 0.5).tan();
        cuts.push(cut);
        let radial = a.cross(axis) * radius;
        let center = p - cut * a - radial;
        let steps = ((angle * 32. / PI).ceil() as usize).max(1);
        for j in 0..=steps {
            let rotate = Quat::from_axis_angle(axis, angle * j as f32 / steps as f32);
            out.push(match j {
                0 => (p - cut * a, a),
                j if j == steps => (p + cut * b, b),
                _ => (center + rotate * radial, rotate * a),
            });
        }
    }
    if radius > 0. {
        let epsilon = radius * 2e-6;
        for i in 0..if closed { n } else { n - 1 } {
            let j = (i + 1) % n;
            ensure!(
                cuts[i] + cuts[j] <= points[i].distance(points[j]) + epsilon,
                "Corner radius {radius} does not fit between points {i} and {j}"
            );
        }
        // Two adjacent fillets can meet exactly on a capsule or a U-turn.
        out.dedup_by(|a, b| a.0.distance(b.0) <= epsilon);
        if closed && out[0].0.distance(out.last().unwrap().0) <= epsilon {
            out.pop();
        }
    }
    ensure!(out.len() >= 2, "Collapsed path");
    Ok(out)
}

fn section(mut points: Vec<Vec2>, bevel: f32, closed: bool) -> Result<Vec<(Vec2, Vec2)>> {
    if closed {
        if points.len() > 1 && points.first() == points.last() {
            points.pop();
        }
        let area: f32 = points
            .iter()
            .zip(points.iter().cycle().skip(1))
            .map(|(p, q)| p.perp_dot(*q))
            .sum();
        ensure!(area != 0., "The section must enclose an area");
        if area < 0. {
            points.reverse();
        }
    }
    let pts: Vec<_> = points.iter().map(|p| p.extend(0.)).collect();
    let mut curve: Vec<_> = path(&pts, bevel, closed)?
        .into_iter()
        .map(|(p, t)| (p.truncate(), Vec2::new(t.y, -t.x)))
        .collect();
    if closed {
        curve.push(curve[0])
    }
    Ok(curve)
}

impl Mesh {
    pub(super) fn turn(
        &mut self,
        points: Vec<Vec2>,
        segments: usize,
        closed: bool,
        bevel: f32,
    ) -> Result<()> {
        if !closed && bevel == 0. {
            return self.lathe(&points, segments);
        }
        let profile = section(points, bevel, closed)?;
        ensure!(
            profile.iter().all(|(p, _)| p.x >= 0.),
            "Use non-negative radii"
        );
        if bevel == 0. {
            return self.lathe(&profile.iter().map(|p| p.0).collect::<Vec<_>>(), segments);
        }
        let rows = profile.len() - 1;
        self.revolve(segments, rows, |v| {
            profile[(v * rows as f32).round() as usize]
        });
        Ok(())
    }

    pub(super) fn sweep(
        &mut self,
        points: &[Vec3],
        profile: Vec<Vec2>,
        bend: f32,
        bevel: f32,
        caps: bool,
        up: Option<Vec3>,
    ) -> Result<()> {
        let path = path(points, bend, false)?;
        let profile = section(profile, bevel, true)?;
        let mut last = path[0].1;
        let up = up.unwrap_or(if last.z.abs() < 0.99 {
            Vec3::Z
        } else {
            Vec3::Y
        });
        let mut u = up
            .cross(last)
            .try_normalize()
            .ok_or_else(|| anyhow::anyhow!("The up direction cannot be parallel to the path"))?;
        let mut axes = Vec::with_capacity(path.len());
        for &(_, t) in &path {
            u = (Quat::from_rotation_arc(last, t) * u).normalize();
            let v = t.cross(u).normalize();
            u = v.cross(t);
            axes.push((u, v));
            last = t;
        }
        let end = path.len() - 1;
        for (k, edge) in profile.windows(2).enumerate() {
            let direction = edge[1].0 - edge[0].0;
            let flat = Vec2::new(direction.y, -direction.x).normalize();
            self.grid(2, path.len(), |i, j| {
                let (u, v) = axes[j];
                let (q, n) = edge[i];
                let n = if bevel > 0. { n } else { flat };
                Vertex {
                    p: path[j].0 + u * q.x + v * q.y,
                    n: u * n.x + v * n.y,
                    uv: Vec2::new(
                        (k + i) as f32 / (profile.len() - 1) as f32,
                        j as f32 / end as f32,
                    ),
                }
            });
        }
        if caps {
            let mut cap = Mesh::default();
            let outline: Vec<_> = profile[..profile.len() - 1].iter().map(|p| p.0).collect();
            cap.polygon(&outline, 0., false)?;
            for j in [0, end] {
                let (u, v) = axes[j];
                let start = self.vertices.len() as u32;
                let n = if j == 0 { -path[j].1 } else { path[j].1 };
                self.vertices.extend(cap.vertices.iter().map(|p| Vertex {
                    p: path[j].0 + u * p.p.x + v * p.p.y,
                    n,
                    uv: p.uv,
                }));
                for &[a, b, c] in cap.indices.as_chunks::<3>().0 {
                    self.indices.extend(if j == 0 {
                        [start + a, start + c, start + b]
                    } else {
                        [start + a, start + b, start + c]
                    });
                }
            }
        }
        Ok(())
    }
}
