//! Numerical kernels shared by Node and the offline player.
#[cfg(not(target_arch = "wasm32"))]
mod compiler;
#[cfg(not(target_arch = "wasm32"))]
pub mod node;
#[cfg(not(target_arch = "wasm32"))]
use node::*;

#[cfg(target_arch = "wasm32")]
mod wasm {
    pub use wasm_bindgen::{JsError as Error, prelude::wasm_bindgen as export};
    pub type Result<T> = std::result::Result<T, Error>;
    pub type Bytes = Vec<u8>;
    pub type Floats = Vec<f32>;
    pub type Numbers = Vec<f64>;
    pub type Indices = Vec<u32>;

    pub fn invalid(reason: &str) -> Error {
        Error::new(reason)
    }
}
#[cfg(target_arch = "wasm32")]
use wasm::*;

// Transfer the buffer to a Node typed array, or pass the Vec to wasm-bindgen.
fn array<T, A: From<Vec<T>>>(values: Vec<T>) -> A {
    A::from(values)
}

const TICK: f64 = 1. / 120.;

pub mod animation;
pub mod cloth;
pub mod field;
pub mod fracture;
pub mod liquid;
pub mod particles;
pub mod patch;
pub mod pixels;
pub mod projection;
pub mod sculpt;
pub mod surface;
pub mod tracking;
pub mod water;

// Scale before squaring and compensate the sum. Used when the result feeds back
// into constraints or the next brush segment.
fn length(delta: glam::DVec3) -> f64 {
    let scale = delta.abs().max_element();
    if scale == 0. {
        return 0.;
    }
    let mut sum: f64 = 0.;
    let mut error = 0.;
    for x in delta.to_array() {
        let q = x / scale;
        let term = q * q - error;
        let next = sum + term;
        error = (next - sum) - term;
        sum = next;
    }
    sum.sqrt() * scale
}
