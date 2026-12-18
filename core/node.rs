//! Mutable typed arrays are borrowed values in napi and slice references
//! in wasm-bindgen. Only kernels that write in-place need a Node adapter.
use crate::{cloth, water};
pub use napi::{
    Error, Result,
    bindgen_prelude::{
        Float32Array as Floats, Float64Array as Numbers, Uint8Array as Bytes,
        Uint32Array as Indices,
    },
};
pub use napi_derive::napi as export;

pub fn invalid(reason: &str) -> Error {
    Error::from_reason(reason.to_owned())
}

pub mod mask;
pub mod track;

#[export(catch_unwind)]
pub fn compile(command: String, input: String) -> Result<String> {
    crate::compiler::run(&command, &input)
        .map(|report| report.to_string())
        .map_err(|error| invalid(&format!("{error:#}")))
}

type Output<'a, T> = &'a mut [T];

#[export]
pub fn heights(t: &water::Tank, out: Output<'_, f32>) {
    water::heights(t, out)
}

#[export]
pub fn vertices(f: &cloth::Fabric, out: Output<'_, f32>) {
    cloth::vertices(f, out)
}

#[export]
pub fn advance(
    pool: &mut crate::particles::Pool,
    values: Output<'_, f64>,
    seconds: f64,
    gx: f64,
    gy: f64,
    gz: f64,
) -> Result<f64> {
    crate::particles::advance(pool, values, seconds, gx, gy, gz)
}

#[export]
pub fn include(drops: Numbers, spacing: f64, bounds: Output<'_, f64>) -> Result<()> {
    crate::liquid::include(drops, spacing, bounds)
}

#[export]
pub fn patch(
    samples: Numbers,
    dimensions: Indices,
    points: Output<'_, f32>,
    normals: Output<'_, f32>,
    uv: Output<'_, f32>,
    indices: Output<'_, u32>,
) -> u32 {
    crate::patch::patch(samples, dimensions, points, normals, uv, indices)
}

#[export]
pub fn shard(
    parts: &mut crate::fracture::Fragments,
    metadata: Output<'_, f64>,
) -> Option<crate::surface::Surface> {
    crate::fracture::shard(parts, metadata)
}

#[export]
pub fn imprint(
    source: Bytes,
    out: Output<'_, u8>,
    corners: Numbers,
    area: Indices,
    opacity: f64,
    blend: String,
    index: u32,
) -> Result<()> {
    crate::pixels::imprint(source, out, corners, area, opacity, blend, index)
}

#[export]
pub fn stamp(mask: Bytes, out: Output<'_, u8>, index: u32) -> Result<()> {
    crate::pixels::stamp(mask, out, index)
}
