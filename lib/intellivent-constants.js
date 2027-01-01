'use strict';

/**
 * BLE Service and Characteristic UUIDs for Intellivent Sky devices
 * Based on: https://github.com/JYxfeldt/pyfreshintellivent
 */

// Device Information Service (Standard BLE)
const UUID_SERVICE = '0000180a-0000-1000-8000-00805f9b34fb';

// Standard Device Information Characteristics
const MODEL_NUMBER = '00002a24-0000-1000-8000-00805f9b34fb';
const FIRMWARE_VERSION = '00002a26-0000-1000-8000-00805f9b34fb';
const HARDWARE_VERSION = '00002a27-0000-1000-8000-00805f9b34fb';
const MANUFACTURER_NAME = '00002a29-0000-1000-8000-00805f9b34fb';

// Intellivent Sky Custom Characteristics
const DEVICE_STATUS = '528b80e8-c47a-4c0a-bdf1-916a7748f412';
const AUTH = '4cad343a-209a-40b7-b911-4d9b3df569b2';
// Read after writing the key: first byte 1 = the fan accepted it
// (pyfreshintellivent characteristics.md, "Authentication")
const AUTH_CONFIRMATION = 'd1ae6b70-ee12-4f6d-b166-d2063dcaffe1';
const HUMIDITY = '7c4adc01-2f33-11e7-93ae-92361f002671';
const LIGHT_VOC = '7c4adc02-2f33-11e7-93ae-92361f002671';
const CONSTANT_SPEED = '7c4adc03-2f33-11e7-93ae-92361f002671';
const TIMER = '7c4adc04-2f33-11e7-93ae-92361f002671';
const AIRING = '7c4adc05-2f33-11e7-93ae-92361f002671';
const PAUSE = '7c4adc06-2f33-11e7-93ae-92361f002671';
const BOOST = '7c4adc07-2f33-11e7-93ae-92361f002671';
const TEMPORARY_SPEED = '7c4adc08-2f33-11e7-93ae-92361f002671';

// Device identification
const DEVICE_NAME_FILTER = 'Intellivent';

// Mode byte (status packet byte 1): the low nibble is the active trigger and
// the high nibble a motor-speed code, so the same trigger shows up as several
// byte values (0x34 and 0x54 are both VOC). Looking the whole byte up misses
// those; decode the nibbles instead (pyfreshintellivent characteristics.md,
// "Sensor packet").
const TRIGGER_MODES = {
  1: 'humidity',
  2: 'light',
  3: 'timer',
  4: 'voc',
  5: 'airing',
  6: 'pause',
  7: 'boost',
  8: 'motor_test',
  9: 'humidity_sinking',
  11: 'delayed_start',
};
// With no trigger active the motor code says whether the fan idles or trickles
const IDLE_MODES = {
  0: 'off',
  1: 'constant_speed',
};

// Detection sensitivity wire values (write path, all channels): 1=low, 2=medium, 3=high
// Mirrors pyfreshintellivent helpers.detection_string_as_int
const DETECTION_ENCODE = {
  low: 1,
  medium: 2,
  high: 3,
};

// Read-path decode differs per channel (mirrors pyfreshintellivent helpers.detection_int_as_string):
const DETECTION_DECODE_REGULAR = { 1: 'low', 2: 'medium', 3: 'high' }; // humidity
const DETECTION_DECODE_NO_LOW = { 1: 'medium', 2: 'medium', 3: 'high' }; // light (device has no "low")
const DETECTION_DECODE_REVERSED = { 1: 'high', 2: 'medium', 3: 'low' }; // VOC (reversed scale)

// Airing write payload requires this constant in byte 1 (pyfreshintellivent parser.airing_write)
const AIRING_MAGIC = 26;

// RPM limits
const MIN_RPM = 800;
const MAX_RPM = 2400;
const DEFAULT_RPM = 1200;

// Fallback for the boost button when the device setting is missing (devices
// paired before the setting existed read undefined until first saved)
const DEFAULT_BOOST_MINUTES = 15;

// Connection settings
// 20 s keepalive poll: the fan drops idle links within minutes, and a
// peripheral-initiated drop wedges Homey's BLE manager until a Homey reboot
// (observed twice 2026-08-18). Keeping the link busy prevents both.
const POLL_INTERVAL = 20000;
const RECONNECT_DELAY = 5000; // base backoff before reconnecting
// Reconnect backoff doubles per consecutive failure and stops growing here.
// It never gives up: a fan that is out of range for hours must come back on
// its own once the signal recovers, without anyone restarting the app.
//
// Was 5 minutes, chosen when scanning was the fragile part: on firmware 13.4.1
// Homey's BLE manager would stop discovering entirely until a reboot
// (athombv/homey-apps-sdk-issues#454), and retry churn made that more likely,
// so slow retries were the safe choice.
//
// Firmware 13.5.0 lists "Fixes a number of issues that could cause BLE to stop
// working as expected until a reboot is performed", and measurement agrees: a
// scan now returns ~32 peripherals where a wedged stack returned 1-2, the
// strong fan has held one link unbroken for over four days, and the weak fan
// has reconnected on its own several times - something it never did on 13.4.1
// without a reboot.
//
// With scanning no longer fragile, the long cap only delays recovery. 60 s is
// three poll intervals: fast enough that a dropped link is picked up within a
// minute, still far enough above POLL_INTERVAL that repeated failures cannot
// become a tight scan loop. Sequence: 5, 10, 20, 40, 60, 60, ...
const MAX_RECONNECT_DELAY = 60000; // 1 minute
// Retries inside a single user-initiated command (button press, Flow action).
// The background poll deliberately uses one attempt and leaves further tries
// to the reconnect scheduler, so failing polls cannot pile up.
const MAX_RECONNECT_ATTEMPTS = 3;
// Consecutive failures before discovery stops trusting Homey's advertisement
// cache and forces a real scan
const FORCE_DISCOVER_AFTER_FAILURES = 2;

// Homey's BLE layer gives service discovery a fixed ~10 s window before it
// throws "Timeout waiting for ServicesResolved". These fans regularly need
// ~16 s to resolve their full GATT database, so a single call can never
// succeed. Retrying ON THE OPEN CONNECTION works because BlueZ keeps
// resolving in the background - each retry is another 10 s window against
// progress already made. Disconnecting instead would discard that progress.
const SERVICE_DISCOVERY_ATTEMPTS = 4;

// Hard ceiling on one find+connect+discover cycle, which runs holding the
// app-wide BLE lock. Homey's connect() can hang indefinitely on a weak
// peripheral (observed >3 min at rssi -81); without this the radio is starved
// for every other device. Must comfortably exceed a normal worst case:
// scan + connect + SERVICE_DISCOVERY_ATTEMPTS * ~10 s.
const CONNECT_TIMEOUT = 75000;

// Ceiling on a single characteristic read/write (and on a disconnect). Homey's
// BLE calls can hang forever on a link that died without a disconnect event,
// and an unbounded GATT call freezes the device's whole operation queue -
// polling and every command with it - until the app restarts. A timeout is
// treated as a lost link and triggers a reconnect.
const GATT_TIMEOUT = 10000;

// How often the connected fan's signal strength (RSSI) is re-read. It is a
// diagnostic for placement and range, so once a minute is plenty, and it
// keeps the extra BLE call off most heartbeat polls.
const RSSI_INTERVAL = 60000;

// How long a user command (tile, Flow card) may take in total, queueing and
// reconnecting included. Past it the caller gets a clear error, and a command
// that has not started yet is dropped rather than run minutes late - a
// stale "boost" arriving long after the user gave up is worse than none.
const USER_COMMAND_TIMEOUT = 30000;

// A connection must have lived this long before a drop resets the reconnect
// backoff. A link that connects and immediately drops again would otherwise
// be retried every RECONNECT_DELAY forever, each retry costing a scan.
const STABLE_CONNECTION_TIME = 120000; // 2 minutes

// Rate limiting settings
const MAX_CONNECTION_FAILURES = 5; // Max failures before extended cooldown
const CONNECTION_FAILURE_WINDOW = 60000; // 1 minute - only recent failures count (was 5 min == POLL_INTERVAL, which tripped the limiter on every cycle)
const EXTENDED_COOLDOWN = 30000; // 30 s cooldown after max failures
// The fan needs a moment to evaluate a written key before the confirmation
// characteristic is meaningful (pyfreshintellivent waits the same second)
const AUTH_CONFIRM_DELAY = 1000;
const AUTH_REGEN_COOLDOWN = 300000; // 5 minutes between auth code regenerations
// How often a read-only device re-reads the AUTH characteristic hoping the fan
// has been put into pairing mode. The connection is persistent, so without
// this a fan put into pairing mode stays read-only until the app restarts.
const AUTH_RETRY_INTERVAL = 60000; // 1 minute

// NOTE: proactive session recycling used to live here. The idea was to always
// be the side that disconnects, since athombv/homey-apps-sdk-issues#454 blames
// PERIPHERAL-initiated drops for wedging Homey's BLE manager. Measured on the
// live Homey, it made things markedly worse:
//
//   recycle every 8 min   bathroom fan died after 83 min
//   no recycling          bathroom fan still connected after 8 h 21 min
//
// Every recycle forces a reconnect, and a reconnect needs a scan - and
// scanning is the fragile part. Holding one connection for as long as possible
// is what the Plejd app does on the same Homey, and its link survives for
// days. The mechanism has been removed rather than defaulted to off, so it
// cannot be switched back on by accident.

module.exports = {
  // Service UUIDs
  UUID_SERVICE,

  // Standard Device Info
  MODEL_NUMBER,
  FIRMWARE_VERSION,
  HARDWARE_VERSION,
  MANUFACTURER_NAME,

  // Custom Characteristics
  DEVICE_STATUS,
  AUTH,
  AUTH_CONFIRMATION,
  HUMIDITY,
  LIGHT_VOC,
  CONSTANT_SPEED,
  TIMER,
  AIRING,
  PAUSE,
  BOOST,
  TEMPORARY_SPEED,

  // Discovery
  DEVICE_NAME_FILTER,

  // Mappings
  TRIGGER_MODES,
  IDLE_MODES,
  DETECTION_ENCODE,
  DETECTION_DECODE_REGULAR,
  DETECTION_DECODE_NO_LOW,
  DETECTION_DECODE_REVERSED,
  AIRING_MAGIC,

  // Limits
  MIN_RPM,
  MAX_RPM,
  DEFAULT_RPM,
  DEFAULT_BOOST_MINUTES,

  // Timeouts
  POLL_INTERVAL,
  RECONNECT_DELAY,
  MAX_RECONNECT_DELAY,
  MAX_RECONNECT_ATTEMPTS,
  FORCE_DISCOVER_AFTER_FAILURES,
  SERVICE_DISCOVERY_ATTEMPTS,
  CONNECT_TIMEOUT,
  GATT_TIMEOUT,
  USER_COMMAND_TIMEOUT,
  RSSI_INTERVAL,
  STABLE_CONNECTION_TIME,

  // Rate limiting
  MAX_CONNECTION_FAILURES,
  CONNECTION_FAILURE_WINDOW,
  EXTENDED_COOLDOWN,
  AUTH_CONFIRM_DELAY,
  AUTH_REGEN_COOLDOWN,
  AUTH_RETRY_INTERVAL,
};
