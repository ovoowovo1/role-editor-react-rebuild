use core::slice;
use std::alloc::{alloc_zeroed, dealloc, handle_alloc_error, Layout};

/// Maximum single WASM FFI allocation size (256 MiB) to guard against integer overflow
/// or hostile/corrupt allocation requests before touching the allocator.
pub const MAX_WASM_BUFFER_BYTES: usize = 256 * 1024 * 1024;

/// Computes an 8-byte aligned layout for an FFI buffer, returning `None` if `bytes`
/// exceeds `MAX_WASM_BUFFER_BYTES` or cannot form a valid `Layout`.
#[inline]
pub fn buffer_layout(bytes: usize) -> Option<Layout> {
    if bytes > MAX_WASM_BUFFER_BYTES {
        return None;
    }
    Layout::from_size_align(bytes.max(1), 8).ok()
}

/// Allocates a zeroed 8-byte aligned buffer for JS/WASM FFI transfer.
/// Returns a null pointer if `bytes` exceeds `MAX_WASM_BUFFER_BYTES`.
#[inline]
pub fn alloc_buffer(bytes: usize) -> *mut u8 {
    let Some(layout) = buffer_layout(bytes) else {
        return core::ptr::null_mut();
    };
    // SAFETY: `layout` has non-zero size (`bytes.max(1)`) and power-of-two alignment (8).
    let ptr = unsafe { alloc_zeroed(layout) };
    if ptr.is_null() {
        handle_alloc_error(layout);
    }
    ptr
}

/// Deallocates a buffer previously returned by `alloc_buffer` with the same `bytes` size.
///
/// # Safety
/// `ptr` must either be null or have been allocated by `alloc_buffer(bytes)` and not yet freed.
#[inline]
pub unsafe fn dealloc_buffer(ptr: *mut u8, bytes: usize) {
    if ptr.is_null() {
        return;
    }
    if let Some(layout) = buffer_layout(bytes) {
        // SAFETY: Caller guarantees `ptr` was allocated with `alloc_buffer(bytes)` (same `layout`)
        // and has not been deallocated previously.
        unsafe { dealloc(ptr, layout) };
    }
}

/// Borrows an immutable slice across the FFI boundary.
/// Returns `None` if `len > 0` and `ptr` is null or misaligned (avoiding panics/traps).
///
/// # Safety
/// When `len > 0`, `ptr` must point to `len` valid, initialized elements of `T` for lifetime `'a`.
#[inline]
pub unsafe fn try_slice_from_raw<'a, T>(ptr: *const T, len: usize) -> Option<&'a [T]> {
    if len == 0 {
        return Some(&[]);
    }
    if ptr.is_null() || !ptr.is_aligned() {
        return None;
    }
    let total_bytes = len.checked_mul(core::mem::size_of::<T>())?;
    if total_bytes > isize::MAX as usize {
        return None;
    }
    // SAFETY: `ptr` is non-null, properly aligned, `len * size_of::<T>() <= isize::MAX`,
    // and caller guarantees `len` initialized `T` elements remain live for `'a`.
    Some(unsafe { slice::from_raw_parts(ptr, len) })
}

/// Borrows a mutable slice across the FFI boundary.
/// Returns `None` if `len > 0` and `ptr` is null or misaligned (avoiding panics/traps).
///
/// # Safety
/// When `len > 0`, `ptr` must point to `len` valid, initialized, exclusively-owned elements of `T`
/// for lifetime `'a`.
#[inline]
pub unsafe fn try_slice_from_raw_mut<'a, T>(ptr: *mut T, len: usize) -> Option<&'a mut [T]> {
    if len == 0 {
        return Some(&mut []);
    }
    if ptr.is_null() || !ptr.is_aligned() {
        return None;
    }
    let total_bytes = len.checked_mul(core::mem::size_of::<T>())?;
    if total_bytes > isize::MAX as usize {
        return None;
    }
    // SAFETY: `ptr` is non-null, properly aligned, `len * size_of::<T>() <= isize::MAX`,
    // and caller guarantees exclusive access to `len` initialized `T` elements for `'a`.
    Some(unsafe { slice::from_raw_parts_mut(ptr, len) })
}

/// Borrows an immutable slice across the FFI boundary, panicking only if invariants are violated.
///
/// # Safety
/// Same as [`try_slice_from_raw`].
#[inline]
pub unsafe fn slice_from_raw<'a, T>(ptr: *const T, len: usize) -> &'a [T] {
    // SAFETY: Invariants forwarded from caller.
    unsafe { try_slice_from_raw(ptr, len) }.expect("invalid FFI const slice pointer or length")
}

/// Borrows a mutable slice across the FFI boundary, panicking only if invariants are violated.
///
/// # Safety
/// Same as [`try_slice_from_raw_mut`].
#[inline]
pub unsafe fn slice_from_raw_mut<'a, T>(ptr: *mut T, len: usize) -> &'a mut [T] {
    // SAFETY: Invariants forwarded from caller.
    unsafe { try_slice_from_raw_mut(ptr, len) }.expect("invalid FFI mut slice pointer or length")
}

/// Validates and borrows a mutable engine handle across the FFI boundary.
/// Returns `None` if `ptr` is null or misaligned.
///
/// # Safety
/// If non-null, `ptr` must point to a live, exclusively-owned `T` created by `Box::into_raw`.
#[inline]
pub unsafe fn engine_mut_opt<'a, T>(ptr: *mut T) -> Option<&'a mut T> {
    if ptr.is_null() || !ptr.is_aligned() {
        return None;
    }
    // SAFETY: `ptr` is non-null, aligned, and caller guarantees exclusive live ownership.
    unsafe { ptr.as_mut() }
}

/// Validates and borrows a shared engine handle across the FFI boundary.
/// Returns `None` if `ptr` is null or misaligned.
///
/// # Safety
/// If non-null, `ptr` must point to a live `T` created by `Box::into_raw`.
#[inline]
pub unsafe fn engine_ref_opt<'a, T>(ptr: *const T) -> Option<&'a T> {
    if ptr.is_null() || !ptr.is_aligned() {
        return None;
    }
    // SAFETY: `ptr` is non-null, aligned, and caller guarantees live shared ownership.
    unsafe { ptr.as_ref() }
}

/// Borrows a mutable engine handle, returning a clear error if null/misaligned.
///
/// # Safety
/// Same as [`engine_mut_opt`].
#[inline]
pub unsafe fn engine_mut<'a, T>(ptr: *mut T) -> &'a mut T {
    // SAFETY: Invariants forwarded from caller.
    unsafe { engine_mut_opt(ptr) }.expect("null or misaligned engine pointer")
}

/// Borrows a shared engine handle, returning a clear error if null/misaligned.
///
/// # Safety
/// Same as [`engine_ref_opt`].
#[inline]
pub unsafe fn engine_ref<'a, T>(ptr: *const T) -> &'a T {
    // SAFETY: Invariants forwarded from caller.
    unsafe { engine_ref_opt(ptr) }.expect("null or misaligned engine pointer")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alloc_and_dealloc_roundtrip() {
        let ptr = alloc_buffer(64);
        assert!(!ptr.is_null());
        // SAFETY: `ptr` was just allocated with 64 zeroed bytes.
        let bytes = unsafe { slice_from_raw(ptr, 64) };
        assert!(bytes.iter().all(|&b| b == 0));
        // SAFETY: `ptr` was allocated with `alloc_buffer(64)`.
        unsafe { dealloc_buffer(ptr, 64) };
    }

    #[test]
    fn alloc_rejects_oversized_request() {
        let ptr = alloc_buffer(MAX_WASM_BUFFER_BYTES + 1);
        assert!(ptr.is_null());
    }

    #[test]
    fn dealloc_null_is_noop() {
        // SAFETY: Null pointer is explicitly allowed as a no-op.
        unsafe { dealloc_buffer(core::ptr::null_mut(), 16) };
    }

    #[test]
    fn try_slice_handles_empty_and_null() {
        // SAFETY: Zero-length slice does not dereference null.
        let empty: Option<&[u32]> = unsafe { try_slice_from_raw(core::ptr::null(), 0) };
        assert_eq!(empty, Some(&[][..]));

        // SAFETY: Null with non-zero length is rejected without dereference.
        let invalid: Option<&[u32]> = unsafe { try_slice_from_raw(core::ptr::null(), 4) };
        assert!(invalid.is_none());
    }

    #[test]
    fn engine_opt_rejects_null() {
        // SAFETY: Null pointer is explicitly handled and returns None.
        assert!(unsafe { engine_ref_opt::<u64>(core::ptr::null()) }.is_none());
        // SAFETY: Null pointer is explicitly handled and returns None.
        assert!(unsafe { engine_mut_opt::<u64>(core::ptr::null_mut()) }.is_none());
    }
}
