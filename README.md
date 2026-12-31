# Presence Map

One map of the whole house in the Home Assistant sidebar, with every presence sensor on it.

- Draw floors, rooms, doors, furniture and zones. Furniture can be round, capsule-shaped, a corner counter and more; tick "Built in" for things like a fireplace.
- Import a floorplan from Sweet Home 3D (`.sh3d`), adjust it, and export it again for 3D floorplan tools that read that format.
- Drag a wall and the rooms that share it follow.
- Place any sensor. It snaps to walls and corners, and its view stops at walls.
- Views are drawn as cones in 3D: set a wall sensor's height and tilt it up or down, or put it on the ceiling. A dashed line shows where the cone meets the floor.
- Ceiling heights can be set per floor, for the part under another floor, and per room.
- Choose which of the sensors inside a device to draw, such as the tracking radar, presence radar and infrared motion of an Everything Presence Pro.
- Half walls and railings have their own height. A sensor looks over a half wall if it hangs higher, except for the floor right behind it, and straight through a railing. Exported to Sweet Home 3D they keep those heights, and an opening without a wall above it leaves no wall at all.
- Doors count as closed and stop a view, openings let it through. For radar you can tick "sees through closed doors".
- Mark outlets and light switches on the walls. Dashed ones come from a photo, faint dotted ones from a similar house, and a question mark means inferred.
- Find out which breaker feeds each outlet and light in Circuits mode, with an energy monitor that measures each circuit. See below.
- Try out sensors in Plan mode before you buy or move them: models from Aqara, Apollo, Everything Smart Home, Shelly, SwitchBot, SONOFF, Philips Hue, ecobee and Inovelli, or your own figures. Each shows the kind of sensor inside, with its chip and radar frequency where known. They are kept apart from your real sensors.
- Watch tracked people move. Rooms and zones light up while someone is in them.
- Zones stored on an Everything Presence Pro or Lite, or on an FP400, are drawn where they really are.

| Sensor | On the map |
|---|---|
| Everything Presence Pro, Lite | Live dots, its zones, its range setting |
| Aqara FP400 with the Aqara FP400 (Matter) integration | Live dots, its zones and regions, its mounting |
| Aqara FP400 on Zigbee2MQTT | Live dots, if its `targets_xy` or `targets` entity is enabled (not tested on a real one) |
| Anything with `target_1_x` and `target_1_y` sensors | Live dots |
| Aqara FP300, Everything Presence One, other motion and occupancy sensors | Its area lights up; these report no position |

## Install

1. In Home Assistant go to Settings > Apps > Install app, open the menu at the top right and choose Repositories.
2. Add `https://github.com/mstrkingdom/Unified-Presence-Map`.
3. Open Presence Map in the list, press Install, then Start, and turn on Show in sidebar.

Updates then show up in Home Assistant like for any other app. Home Assistant can only read the repository while it is public.
Without that, copy the `presence_map` folder into the `local_apps` folder (`addons` on older versions) and choose
Check for updates in the same menu.

## Which sensors it lists

Each real sensor once. Home Assistant can keep several device entries for one sensor, one per integration that knows it,
and it also lists apps and HACS downloads as devices. Entries that share an address or identifier are combined, and software
and entries without presence or position entities are left out. An old entry whose entities still exist stays in the
list as Offline until you delete that device in Home Assistant.

## Which breaker feeds what

Circuits mode needs an energy monitor with a sensor in watts for each breaker. Under Set up it can take the circuits and their
names from Home Assistant's Energy dashboard. Then choose an outlet, switch on something big such as a hair dryer, and the breaker
whose load jumps is offered to save. If only a main jumps, the outlet is on a breaker without a sensor.
Lights use too little for that: switch them on and off twice in step with the page, or switch a breaker off and tick what went dark.
The map colours each outlet by breaker, and the list can be downloaded as a spreadsheet (CSV).

The Panel page draws the panel space by space, with each breaker's size, double and tandem breakers, what is written next to it and
what was found on it. It can be saved, loaded and printed as a directory. It can also read up to 90 days of daily figures from Home
Assistant, one breaker at a time, to show which breakers were hardly used. That is a list to look into, not breakers to combine.

It follows the chosen sensors only while Circuits mode is open. Results are kept in the app's own data by each outlet's code,
so they survive importing a new floorplan. Without a monitor for each breaker, only the last method works.

## What it changes in Home Assistant

Nothing by itself. The one thing it can switch is an FP400's Live tracking, and only when you press that button.
It does not write zones to sensors, and zones drawn on the map do not become Home Assistant entities yet.
The map is stored in the app's own data, so Home Assistant backups include it.

## Development

    pip install aiohttp pytest
    python -m pytest tests && node --test tests/*.mjs

    python tests/fake_ha.py 8123
    cd presence_map && HA_WS_URL=ws://127.0.0.1:8123/ws HA_TOKEN=secret DATA_DIR=/tmp/map python -m app.server
