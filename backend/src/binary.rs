use crate::error::ApiError;

pub const MAX_U32: u32 = u32::MAX;

/// Validates an action payload (without the leading kind byte).
pub fn validate_payload(kind: u8, payload: &[u8]) -> Result<(), ApiError> {
    match kind {
        0 | 2 | 3 => {
            let wide = kind == 3;
            let header_len = if wide {
                21
            } else if kind == 2 {
                19
            } else {
                18
            };
            if payload.len() < header_len {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke payload too short",
                ));
            }
            if !matches!(payload[4], 0 | 1) {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke pen type must be 0 or 1",
                ));
            }
            if wide {
                let base_width =
                    f32::from_le_bytes([payload[5], payload[6], payload[7], payload[8]]);
                if !base_width.is_finite() || base_width <= 0.0 {
                    return Err(ApiError::bad_request(
                        "invalid_stroke",
                        "Stroke base width must be finite and positive",
                    ));
                }
            } else if u16::from_le_bytes([payload[5], payload[6]]) == 0 {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke base width must be positive",
                ));
            }
            let x0_off = if wide { 11 } else { 9 };
            let y0_off = if wide { 15 } else { 13 };
            let x0 = f32::from_le_bytes([
                payload[x0_off],
                payload[x0_off + 1],
                payload[x0_off + 2],
                payload[x0_off + 3],
            ]);
            let y0 = f32::from_le_bytes([
                payload[y0_off],
                payload[y0_off + 1],
                payload[y0_off + 2],
                payload[y0_off + 3],
            ]);
            if !x0.is_finite() || !y0.is_finite() {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke origin must be finite",
                ));
            }
            if kind == 2 || kind == 3 {
                let exp_off = if wide { 20 } else { 18 };
                let delta_exp = payload[exp_off] as i8;
                if !(-24..=8).contains(&delta_exp) {
                    return Err(ApiError::bad_request(
                        "invalid_stroke",
                        "Stroke delta exponent must be between -24 and 8",
                    ));
                }
            }
            let count_off = if wide { 9 } else { 7 };
            let point_count =
                u16::from_le_bytes([payload[count_off], payload[count_off + 1]]) as usize;
            if point_count == 0 {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    "Stroke must contain at least one point",
                ));
            }
            let expected = header_len
                .checked_add(5usize.saturating_mul(point_count - 1))
                .ok_or_else(|| ApiError::bad_request("invalid_stroke", "Invalid point count"))?;
            if payload.len() != expected {
                return Err(ApiError::bad_request(
                    "invalid_stroke",
                    format!(
                        "Stroke payload length mismatch: expected {expected}, got {}",
                        payload.len()
                    ),
                ));
            }
            Ok(())
        }
        1 => {
            if payload.len() != 4 {
                return Err(ApiError::bad_request(
                    "invalid_erase",
                    "Erase payload must be exactly 4 bytes",
                ));
            }
            Ok(())
        }
        _ => Err(ApiError::bad_request(
            "invalid_action_kind",
            "Action kind must be a stroke (0, 2, 3) or erase (1)",
        )),
    }
}

pub fn read_u32_le(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

/// Builds an /actions binary response body.
/// Header: [revision: u32][truncate_to: u32]
/// Records: [seq: u32][kind: u8][payload_len: u32][payload...]
pub fn build_actions_stream(
    revision: i64,
    truncate_to: u32,
    records: &[(i64, u8, Vec<u8>)],
) -> Result<Vec<u8>, ApiError> {
    let revision = u32::try_from(revision)
        .map_err(|_| ApiError::internal("Action stream revision out of range"))?;
    let mut out =
        Vec::with_capacity(8 + records.iter().map(|(_, _, p)| 9 + p.len()).sum::<usize>());
    out.extend_from_slice(&revision.to_le_bytes());
    out.extend_from_slice(&truncate_to.to_le_bytes());
    for (seq, kind, payload) in records {
        let seq = u32::try_from(*seq)
            .map_err(|_| ApiError::internal("Action stream sequence out of range"))?;
        let len = u32::try_from(payload.len())
            .map_err(|_| ApiError::internal("Action payload too large"))?;
        out.extend_from_slice(&seq.to_le_bytes());
        out.push(*kind);
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(payload);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stroke_payload(x: f32, y: f32, pen: u8, width: u16) -> Vec<u8> {
        let mut p = vec![10, 20, 30, 255, pen];
        p.extend_from_slice(&width.to_le_bytes());
        p.extend_from_slice(&1u16.to_le_bytes());
        p.extend_from_slice(&x.to_le_bytes());
        p.extend_from_slice(&y.to_le_bytes());
        p.push(128);
        p
    }

    #[test]
    fn rejects_invalid_stroke_semantics() {
        for (x, y) in [
            (f32::NAN, 0.0),
            (f32::INFINITY, 0.0),
            (0.0, f32::NEG_INFINITY),
        ] {
            let err = validate_payload(0, &stroke_payload(x, y, 0, 25)).unwrap_err();
            assert_eq!(err.error, "invalid_stroke");
        }
        assert_eq!(
            validate_payload(0, &stroke_payload(0.0, 0.0, 2, 25))
                .unwrap_err()
                .error,
            "invalid_stroke"
        );
        assert_eq!(
            validate_payload(0, &stroke_payload(0.0, 0.0, 0, 0))
                .unwrap_err()
                .error,
            "invalid_stroke"
        );
    }

    #[test]
    fn validates_scaled_v2_stroke_payload() {
        let mut p = stroke_payload(1.5, -2.5, 0, 25);
        p.push((-10i8) as u8);
        validate_payload(2, &p).unwrap();
        p[18] = 9;
        assert_eq!(validate_payload(2, &p).unwrap_err().error, "invalid_stroke");
    }

    #[test]
    fn validates_wide_stroke_payloads() {
        let mut p = vec![10, 20, 30, 255, 0];
        p.extend_from_slice(&0.001f32.to_le_bytes());
        p.extend_from_slice(&1u16.to_le_bytes());
        p.extend_from_slice(&1.5f32.to_le_bytes());
        p.extend_from_slice(&(-2.5f32).to_le_bytes());
        p.push(128);
        p.push((-24i8) as u8);
        validate_payload(3, &p).unwrap();
        p[5..9].copy_from_slice(&0.0f32.to_le_bytes());
        assert_eq!(validate_payload(3, &p).unwrap_err().error, "invalid_stroke");
        p[5..9].copy_from_slice(&f32::NAN.to_le_bytes());
        assert_eq!(validate_payload(3, &p).unwrap_err().error, "invalid_stroke");
    }
}
