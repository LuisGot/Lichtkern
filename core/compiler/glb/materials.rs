use crate::compiler::{
    mesh::Mesh,
    scene::{Material, Part, Scene, Value},
};
use anyhow::Result;
use glam::Vec3;
use serde_json::{Value as Json, json};
use std::collections::HashMap;

pub(super) fn animated_finish(m: &Material) -> bool {
    matches!(m.opacity, Value::Motion { .. })
        || (!m.unlit
            && [&m.emission, &m.metallic, &m.roughness]
                .iter()
                .any(|v| matches!(v, Value::Motion { .. })))
}

fn pbr(color: Vec3, material: &Material, time: f32) -> Json {
    let mut m = json!({"pbrMetallicRoughness":{
        "baseColorFactor":color.extend(material.opacity.at(time)), "metallicFactor":material.metallic.at(time),
        "roughnessFactor":material.roughness.at(time)
    }});
    if material.opacity.at(time) < 1. {
        m["alphaMode"] = json!("BLEND");
    }
    if material.unlit {
        m["doubleSided"] = json!(true);
        m["extensions"] = json!({"KHR_materials_unlit":{}});
        return m;
    }
    let intensity = material.emission.at(time);
    if intensity > 0. {
        m["emissiveFactor"] = json!(color * intensity.min(1.));
        if intensity > 1. {
            m["extensions"] =
                json!({"KHR_materials_emissive_strength":{"emissiveStrength":intensity}});
        }
    }
    m
}

// Keep only the images referenced by the exported material slots.
pub(super) struct Palette<'a> {
    scene: &'a Scene,
    still: Option<f32>,
    texture_ids: Vec<Option<usize>>,
    material_ids: HashMap<String, usize>,
    pub materials: Vec<Json>,
    pub used_maps: Vec<usize>,
    pub finishes: Vec<(usize, &'a Part)>,
}

impl<'a> Palette<'a> {
    pub fn new(scene: &'a Scene, still: Option<f32>) -> Self {
        Self {
            scene,
            still,
            texture_ids: vec![None; scene.maps.len()],
            material_ids: HashMap::new(),
            materials: vec![],
            used_maps: vec![],
            finishes: vec![],
        }
    }

    pub fn bind(&mut self, part: &'a Part, mesh: &Mesh) -> Result<usize> {
        let Self {
            scene,
            still,
            texture_ids,
            material_ids,
            materials,
            used_maps,
            finishes,
        } = self;
        let time = still.unwrap_or(0.);
        let meters = scene.meters();
        let mut material = pbr(part.color, &part.material, time);
        let optics = &part.material;
        if optics.coat > 0. {
            material["extensions"]["KHR_materials_clearcoat"] = json!({
                "clearcoatFactor": optics.coat,
                "clearcoatRoughnessFactor": optics.coat_roughness,
            });
        }
        if optics.transmission > 0. {
            let extensions = &mut material["extensions"];
            extensions["KHR_materials_transmission"] =
                json!({"transmissionFactor":optics.transmission});
            extensions["KHR_materials_ior"] = json!({"ior":optics.ior});
            let depth = optics.depth(mesh) * meters;
            if depth > 0. {
                extensions["KHR_materials_volume"] = json!({"thicknessFactor":depth});
            }
        }
        let mut bind = |slot: usize| {
            let id = texture_ids[slot - 1].get_or_insert_with(|| {
                used_maps.push(slot - 1);
                used_maps.len() - 1
            });
            json!({"index":*id})
        };
        if part.map > 0 {
            material["pbrMetallicRoughness"]["baseColorTexture"] = bind(part.map);
            if scene.maps[part.map - 1].has_alpha() {
                material["alphaMode"] = json!("BLEND");
            }
        }
        if part.normal_map > 0 {
            material["normalTexture"] = bind(part.normal_map);
        }
        if part.orm_map > 0 {
            let texture = bind(part.orm_map);
            material["occlusionTexture"] = texture.clone();
            material["pbrMetallicRoughness"]["metallicRoughnessTexture"] = texture;
        }
        // Equal first frames can hide different materials. Share only if
        // both the base properties and their curves are identical.
        let mut key = material.to_string();
        let moving = still.is_none() && animated_finish(optics);
        if moving {
            key.push_str(&serde_json::to_string(&[
                &optics.opacity,
                &optics.emission,
                &optics.metallic,
                &optics.roughness,
            ])?);
        }
        let mat = *material_ids.entry(key).or_insert_with(|| {
            // Blender binds material animation by name, even in different groups.
            material["name"] = json!(part.path);
            if moving {
                let id = materials.len();
                finishes.push((id, part));
                if matches!(optics.opacity, Value::Motion { .. }) {
                    material["alphaMode"] = json!("BLEND");
                }
                if !optics.unlit && matches!(optics.emission, Value::Motion { .. }) {
                    material["emissiveFactor"] = json!(part.color);
                    material["extensions"]["KHR_materials_emissive_strength"]["emissiveStrength"] =
                        json!(optics.emission.at(time));
                }
            }
            materials.push(material);
            materials.len() - 1
        });

        Ok(mat)
    }
}
