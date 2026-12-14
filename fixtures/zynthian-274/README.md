# The 20 Zynthian records the store refused as binary-not-in-files (plugin-qualification#274)

`records.json`: per plugin, the record's binary block as the Pi 5 batch measured it (from plugin-qualification-db's
`records/rpi5/zynthian-vangelis-grid-48000-128/`, `source` names the file), and what
`plugin-hostd 0.23.9 -c <lv2_path conf> --pin-files <uri>` printed for it on the Pi 5 on 2026-12-05, `LV2_PATH` from
`zynthian_envars.sh` (plugin-hostd#445). The 20 are the `binary-not-in-files` refusals of the Pi's sync run of
2026-12-05 08:21 (journal). 17 eq10q plugins and drmr are rooted in `lv2-gtk-ui-bridge.lv2`, whose manifest names their
URIs; dexed and the stereo mixer declare `lv2:binary` in a `rdfs:seeAlso` file and the list misses it.
