//! The text of a date or time value, as the PostgreSQL and MySQL servers write it.
//!
//! Both drivers receive these values in the binary form. The text is what every language of this library returns for
//! them, so it is written here, from the numbers the server sent, over their whole range (`infinity`, BC, year 294276).

use jiff::tz::{TimeZone, TimeZoneDatabase};
use jiff::Timestamp;

const DAY: i64 = 86_400_000_000; // microseconds
const DAYS_1970_TO_2000: i64 = 10_957;

/// The time zone of a session, as the server reports it.
#[derive(Clone, Debug, Default)]
pub struct Zone(Option<TimeZone>); // None: UTC
impl Zone {
    /// `name` is a `TimeZone` setting: a name of the time zone database, or a POSIX form such as `<+09>-09`, which is
    /// what `SET TIME ZONE 9` reports. A name that is neither reads as UTC: the text then ends in `+00`, and still
    /// names the same instant.
    pub fn named(name: &str) -> Zone {
        if matches!(name, "UTC" | "Etc/UTC" | "GMT") {
            return Zone(None);
        }
        // The server puts the offset itself in the name, `<-03:30>`, which is not a POSIX abbreviation.
        let offset = name
            .strip_prefix('<')
            .and_then(|n| n.split_once('>'))
            .map(|(_, offset)| format!("XXX{offset}"));
        let posix = || TimeZone::posix(offset.as_deref().unwrap_or(name));
        Zone(
            TimeZoneDatabase::bundled()
                .get(name)
                .or_else(|_| posix())
                .ok(),
        )
    }
    /// Seconds east of UTC at `unix`, an instant in seconds.
    fn offset(&self, unix: i64) -> i64 {
        let Some(zone) = &self.0 else { return 0 };
        // jiff ends in the year 9999. The calendar, and with it the rules of a zone, repeats every 400 years.
        const CYCLE: i64 = 146_097 * 86_400;
        let beyond = (unix - Timestamp::MAX.as_second()).max(0);
        let unix = (unix - (beyond + CYCLE - 1) / CYCLE * CYCLE).max(Timestamp::MIN.as_second());
        Timestamp::from_second(unix).map_or(0, |at| i64::from(zone.to_offset(at).seconds()))
    }
}

/// PostgreSQL `date`: days since 2000-01-01.
pub fn pg_date(days: i32) -> String {
    match days {
        i32::MAX => "infinity".into(),
        i32::MIN => "-infinity".into(),
        _ => dated(i64::from(days), |_| {}),
    }
}
/// PostgreSQL `timestamp`: microseconds since 2000-01-01.
pub fn pg_timestamp(micros: i64) -> String {
    infinite(micros).unwrap_or_else(|| {
        dated(micros.div_euclid(DAY), |out| {
            out.push(' ');
            clock(out, micros.rem_euclid(DAY));
        })
    })
}
/// PostgreSQL `timestamptz`: the same instant in the time of `zone`, with its offset.
pub fn pg_timestamptz(micros: i64, zone: &Zone) -> String {
    infinite(micros).unwrap_or_else(|| {
        let offset = zone.offset(micros.div_euclid(1_000_000) + DAYS_1970_TO_2000 * 86_400);
        let local = micros + offset * 1_000_000;
        dated(local.div_euclid(DAY), |out| {
            out.push(' ');
            clock(out, local.rem_euclid(DAY));
            push_offset(out, offset);
        })
    })
}
/// PostgreSQL `time`: microseconds since midnight; the end of the day is `24:00:00`.
pub fn pg_time(micros: i64) -> String {
    let mut out = String::with_capacity(15);
    clock(&mut out, micros);
    out
}
/// PostgreSQL `timetz`: a `time`, and its zone in seconds WEST of UTC.
pub fn pg_timetz(micros: i64, west: i32) -> String {
    let mut out = pg_time(micros);
    push_offset(&mut out, -i64::from(west));
    out
}
/// PostgreSQL `interval`, in the server's default style.
pub fn pg_interval(micros: i64, days: i32, months: i32) -> String {
    let mut out = String::new();
    let mut negative = false; // a positive part after a negative one is written with its sign
    for (n, unit) in [(months / 12, "year"), (months % 12, "mon"), (days, "day")] {
        if n == 0 {
            continue;
        }
        let space = if out.is_empty() { "" } else { " " };
        let sign = if negative && n > 0 { "+" } else { "" };
        out += &format!("{space}{sign}{n} {unit}{}", if n == 1 { "" } else { "s" });
        negative = n < 0;
    }
    if micros != 0 || out.is_empty() {
        if !out.is_empty() {
            out.push(' ');
        }
        if micros < 0 {
            out.push('-');
        } else if negative {
            out.push('+');
        }
        clock_of(&mut out, micros.unsigned_abs());
    }
    out
}

/// MySQL `DATE`, `DATETIME` and `TIMESTAMP` in the binary protocol, the leading length included. `digits` is how many
/// digits the column declares for the fraction of a second.
pub fn my_datetime(raw: &[u8], date_only: bool, digits: usize) -> Option<String> {
    let v = raw.get(1..)?;
    let at = |i: usize| v.get(i).copied().unwrap_or(0); // the server leaves trailing zeros out
    let mut out = String::with_capacity(26);
    push(&mut out, u32::from(u16::from_le_bytes([at(0), at(1)])), 4);
    for i in [2, 3] {
        out.push('-');
        push(&mut out, u32::from(at(i)), 2);
    }
    if !date_only {
        for (i, before) in [(4, ' '), (5, ':'), (6, ':')] {
            out.push(before);
            push(&mut out, u32::from(at(i)), 2);
        }
        push_digits(
            &mut out,
            u32::from_le_bytes([at(7), at(8), at(9), at(10)]),
            digits,
        );
    }
    Some(out)
}
/// MySQL `TIME` in the binary protocol, the leading length included: `-01:00:00`, `100:05:00`.
pub fn my_time(raw: &[u8], digits: usize) -> Option<String> {
    let v = raw.get(1..)?;
    let at = |i: usize| v.get(i).copied().unwrap_or(0);
    let mut out = String::with_capacity(17);
    if at(0) == 1 {
        out.push('-');
    }
    let days = u32::from_le_bytes([at(1), at(2), at(3), at(4)]);
    push(&mut out, days * 24 + u32::from(at(5)), 2);
    for i in [6, 7] {
        out.push(':');
        push(&mut out, u32::from(at(i)), 2);
    }
    push_digits(
        &mut out,
        u32::from_le_bytes([at(8), at(9), at(10), at(11)]),
        digits,
    );
    Some(out)
}

fn infinite(micros: i64) -> Option<String> {
    match micros {
        i64::MAX => Some("infinity".into()),
        i64::MIN => Some("-infinity".into()),
        _ => None,
    }
}
/// The date of a day since 2000-01-01, then what `rest` adds; a year before 1 ends in ` BC`.
fn dated(day: i64, rest: impl FnOnce(&mut String)) -> String {
    let (year, month, date) = civil(day + DAYS_1970_TO_2000);
    let mut out = String::with_capacity(29);
    push(&mut out, if year > 0 { year } else { 1 - year } as u32, 4);
    out.push('-');
    push(&mut out, month, 2);
    out.push('-');
    push(&mut out, date, 2);
    rest(&mut out);
    if year <= 0 {
        out.push_str(" BC");
    }
    out
}
/// The proleptic Gregorian date of a day since 1970-01-01.
fn civil(day: i64) -> (i64, u32, u32) {
    let day = day + 719_468; // from 0000-03-01, so that a leap day ends a year
    let era = day.div_euclid(146_097);
    let of_era = day.rem_euclid(146_097);
    let year = (of_era - of_era / 1_460 + of_era / 36_524 - of_era / 146_096) / 365;
    let of_year = of_era - (365 * year + year / 4 - year / 100);
    let month = (5 * of_year + 2) / 153; // 0 is March
    let date = of_year - (153 * month + 2) / 5 + 1;
    let month = if month < 10 { month + 3 } else { month - 9 };
    (
        year + era * 400 + i64::from(month <= 2),
        month as u32,
        date as u32,
    )
}
fn clock(out: &mut String, micros: i64) {
    clock_of(out, micros.unsigned_abs());
}
/// `HH:MM:SS`, and the fraction without its trailing zeros.
fn clock_of(out: &mut String, micros: u64) {
    let seconds = micros / 1_000_000;
    push(out, (seconds / 3600) as u32, 2);
    out.push(':');
    push(out, (seconds / 60 % 60) as u32, 2);
    out.push(':');
    push(out, (seconds % 60) as u32, 2);
    let mut fraction = (micros % 1_000_000) as u32;
    if fraction > 0 {
        let mut digits = 6;
        while fraction.is_multiple_of(10) {
            fraction /= 10;
            digits -= 1;
        }
        out.push('.');
        push(out, fraction, digits);
    }
}
/// `+09`, `+05:30`, `+00:19:32`.
fn push_offset(out: &mut String, offset: i64) {
    out.push(if offset < 0 { '-' } else { '+' });
    let offset = offset.unsigned_abs() as u32;
    push(out, offset / 3600, 2);
    let (minutes, seconds) = (offset / 60 % 60, offset % 60);
    if minutes > 0 || seconds > 0 {
        out.push(':');
        push(out, minutes, 2);
    }
    if seconds > 0 {
        out.push(':');
        push(out, seconds, 2);
    }
}
/// The first `digits` digits of a fraction of microseconds.
fn push_digits(out: &mut String, micros: u32, digits: usize) {
    if digits > 0 {
        out.push('.');
        push(out, micros / 10u32.pow(6 - digits.min(6) as u32), digits);
    }
}
/// `n` with at least `width` digits.
fn push(out: &mut String, n: u32, width: usize) {
    let mut digits = [b'0'; 10];
    let (mut n, mut used) = (n, 0);
    while n > 0 || used < width {
        used += 1;
        digits[10 - used] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    out.extend(digits[10 - used..].iter().map(|d| char::from(*d)));
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: i64 = 1_000_000;

    #[test]
    fn dates_over_the_whole_range() {
        assert_eq!(pg_date(0), "2000-01-01");
        assert_eq!(pg_date(60), "2000-03-01"); // 2000 is a leap year
        assert_eq!(pg_date(-730_119), "0001-01-01");
        assert_eq!(pg_date(-730_120), "0001-12-31 BC");
        assert_eq!(pg_date(2_921_939), "9999-12-31");
        assert_eq!(pg_date(2_921_940), "10000-01-01");
        assert_eq!(pg_date(i32::MAX), "infinity");
        assert_eq!(pg_date(i32::MIN), "-infinity");
    }

    #[test]
    fn timestamps_drop_the_trailing_zeros_of_the_fraction() {
        assert_eq!(pg_timestamp(0), "2000-01-01 00:00:00");
        assert_eq!(pg_timestamp(S / 2), "2000-01-01 00:00:00.5");
        assert_eq!(pg_timestamp(-1), "1999-12-31 23:59:59.999999");
        assert_eq!(pg_timestamp(i64::MAX), "infinity");
    }

    #[test]
    fn timestamptz_follows_the_zone() {
        let at = |name: &str, micros| pg_timestamptz(micros, &Zone::named(name));
        assert_eq!(at("UTC", 0), "2000-01-01 00:00:00+00");
        assert_eq!(at("Asia/Tokyo", S / 2), "2000-01-01 09:00:00.5+09");
        assert_eq!(at("Asia/Kolkata", 0), "2000-01-01 05:30:00+05:30");
        assert_eq!(at("America/New_York", 0), "1999-12-31 19:00:00-05");
        assert_eq!(at("America/New_York", 182 * DAY), "2000-06-30 20:00:00-04"); // summer time
        assert_eq!(at("<+09>-09", 0), "2000-01-01 09:00:00+09");
        assert_eq!(at("<-03:30>+03:30", 0), "1999-12-31 20:30:00-03:30");
        assert_eq!(at("no such zone", 0), "2000-01-01 00:00:00+00");
        assert_eq!(at("Asia/Tokyo", i64::MIN), "-infinity");
    }

    #[test]
    fn times() {
        assert_eq!(pg_time(8 * 3600 * S + 5 * 60 * S + S / 4), "08:05:00.25");
        assert_eq!(pg_time(DAY), "24:00:00");
        assert_eq!(pg_timetz(8 * 3600 * S, -9 * 3600), "08:00:00+09");
    }

    #[test]
    fn intervals_in_the_postgres_style() {
        assert_eq!(pg_interval(0, 0, 0), "00:00:00");
        assert_eq!(pg_interval(7200 * S, 1, 0), "1 day 02:00:00");
        assert_eq!(pg_interval(0, 0, 1), "1 mon");
        assert_eq!(pg_interval(-S, 3, 14), "1 year 2 mons 3 days -00:00:01");
        assert_eq!(pg_interval(S, 2, -1), "-1 mons +2 days 00:00:01");
        assert_eq!(pg_interval(S, -2, 0), "-2 days +00:00:01");
    }

    #[test]
    fn mysql_values_keep_the_digits_the_column_declares() {
        let half = [11, 0xEA, 7, 6, 1, 4, 30, 0, 0x20, 0xA1, 7, 0];
        assert_eq!(
            my_datetime(&half, false, 6).unwrap(),
            "2026-06-01 04:30:00.500000"
        );
        assert_eq!(
            my_datetime(&half, false, 1).unwrap(),
            "2026-06-01 04:30:00.5"
        );
        assert_eq!(
            my_datetime(&half[..8], false, 3).unwrap(),
            "2026-06-01 04:30:00.000"
        );
        assert_eq!(
            my_datetime(&[4, 0xEA, 7, 6, 1], true, 0).unwrap(),
            "2026-06-01"
        );
        assert_eq!(
            my_datetime(&[4, 0xEA, 7, 6, 1], false, 0).unwrap(),
            "2026-06-01 00:00:00"
        );
        assert_eq!(
            my_time(&[8, 0, 4, 0, 0, 0, 4, 5, 0], 0).unwrap(),
            "100:05:00"
        );
        assert_eq!(
            my_time(&[8, 1, 0, 0, 0, 0, 1, 0, 0], 0).unwrap(),
            "-01:00:00"
        );
        assert_eq!(my_time(&[0], 0).unwrap(), "00:00:00");
    }
}
