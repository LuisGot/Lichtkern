use super::Particle;
use glam::DVec3;

pub(super) struct Barrier {
    a: DVec3,
    b: DVec3,
    axis: DVec3,
    length: f64,
    radius: f64,
    bounce: f64,
}

struct Hit {
    time: f64,
    center: DVec3,
    normal: DVec3,
    bounce: f64,
}

// First entry into a sphere, or into the circle perpendicular to a tube.
// Use the product of the roots to avoid cancellation near contact.
fn entry(offset: DVec3, travel: DVec3, radius: f64) -> Option<f64> {
    let towards = -offset.dot(travel);
    if towards <= 0. {
        return None;
    }
    let distance = (offset.length_squared() - radius * radius).max(0.);
    let discriminant = towards * towards - travel.length_squared() * distance;
    if discriminant <= 0. {
        return None;
    }
    let time = distance / (towards + discriminant.sqrt());
    (time <= 1.).then_some(time)
}

impl Barrier {
    pub fn new(a: DVec3, b: DVec3, radius: f64, bounce: f64) -> Self {
        Self {
            a,
            b,
            radius,
            bounce,
            axis: (b - a).normalize_or_zero(),
            length: (b - a).length(),
        }
    }

    fn hit(&self, start: DVec3, travel: DVec3, radius: f64) -> Option<Hit> {
        let r = radius + self.radius;
        let end = start + travel;
        if (start.min(end) - self.a.max(self.b)).max_element() > r
            || (self.a.min(self.b) - start.max(end)).max_element() > r
        {
            return None;
        }
        let offset = start - self.a;
        let along = offset.dot(self.axis);
        let speed = travel.dot(self.axis);
        let nearest = self.a + self.axis * along.clamp(0., self.length);
        let hit = |time, point, radial: DVec3| {
            let normal = radial.try_normalize().unwrap_or_else(|| {
                if self.length > 0. {
                    self.axis.any_orthonormal_vector()
                } else {
                    (-travel).normalize_or(DVec3::Y)
                }
            });
            Hit {
                time,
                center: point + normal * r,
                normal,
                bounce: self.bounce,
            }
        };
        // A newly emitted drop can start inside a collider.
        if (start - nearest).length_squared() < r * r * (1. - 1e-12) {
            return Some(hit(0., nearest, start - nearest));
        }
        let across = offset - self.axis * along;
        let motion = travel - self.axis * speed;
        if let Some(t) = entry(across, motion, r) {
            let h = along + t * speed;
            if (0. ..=self.length).contains(&h) {
                return Some(hit(t, self.a + self.axis * h, across + motion * t));
            }
        }
        for (center, sign, limit) in [(self.a, -1., 0.), (self.b, 1., self.length)] {
            if let Some(t) = entry(start - center, travel, r)
                && sign * (along + speed * t - limit) >= 0.
            {
                return Some(hit(t, center, start - center + travel * t));
            }
        }
        None
    }
}

// A polyline has spatially coherent neighbours. Skip runs of segments
// together and preserve author order to break ties at exactly the same time.
struct Section {
    lo: DVec3,
    hi: DVec3,
    edges: Vec<Barrier>,
}

#[derive(Default)]
pub(super) struct Contacts {
    sections: Vec<Section>,
    pub starts: Vec<DVec3>,
}

impl Contacts {
    pub fn add(&mut self, edge: Barrier) {
        const COUNT: usize = 8;
        let lo = edge.a.min(edge.b) - edge.radius;
        let hi = edge.a.max(edge.b) + edge.radius;
        if let Some(section) = self.sections.last_mut()
            && section.edges.len() < COUNT
        {
            section.lo = section.lo.min(lo);
            section.hi = section.hi.max(hi);
            section.edges.push(edge);
        } else {
            self.sections.push(Section {
                lo,
                hi,
                edges: vec![edge],
            });
        }
    }

    pub fn solve(&self, particles: &mut [Particle]) {
        for (p, &origin) in particles.iter_mut().zip(&self.starts) {
            if p.life <= 0. {
                continue;
            }
            let mut travel = p.p - origin;
            p.p = origin;
            // Bound work when several walls meet or the sphere cannot fit.
            for _ in 0..8 {
                let end = p.p + travel;
                let lo = p.p.min(end) - p.radius;
                let hi = p.p.max(end) + p.radius;
                let hit = self
                    .sections
                    .iter()
                    .filter(|s| lo.cmple(s.hi).all() && hi.cmpge(s.lo).all())
                    .flat_map(|s| &s.edges)
                    .filter_map(|s| s.hit(p.p, travel, p.radius))
                    .min_by(|a, b| a.time.total_cmp(&b.time));
                let Some(hit) = hit else {
                    p.p += travel;
                    break;
                };
                p.p = hit.center;
                let reflect =
                    |v: DVec3| v - hit.normal * ((1. + hit.bounce) * v.dot(hit.normal).min(0.));
                travel = reflect(travel) * (1. - hit.time);
                p.v = reflect(p.v);
            }
        }
    }
}
