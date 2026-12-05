# Two of the 20 Zynthian records the store refused (plugin-qualify#274)

`records.json`: per plugin, the record's binary block as the Pi 5 batch measured it (from plugin-db-qualification's
`records/rpi5/zynthian-vangelis-grid-48000-128/`), and what `plugin-hostd 0.23.9 -c <lv2_path conf> --pin-files <uri>`
printed for it on the Pi 5 on 2026-12-05 (plugin-hostd#445): the stereo mixer's `lv2:binary` is in its `rdfs:seeAlso`
file and the list misses it; eq10q's gate is rooted in `lv2-gtk-ui-bridge.lv2`, whose manifest names every eq10q URI.
