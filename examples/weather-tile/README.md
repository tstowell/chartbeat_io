# weather-tile

A weather board as an HTML dashboard item, built from the US National Weather Service API (`api.weather.gov`). No API key, no AI, standard-library Python 3.9 or later, GET requests only. US locations only, because that's what NWS covers.

The tile has:

- the place name, any active alerts as pills (warnings red, advisories and watches amber, at most two) and the time of the reading;
- a big current temperature with sky, wind and "Feels" (wind chill or heat index, when it differs by 2° or more);
- the next four forecast periods, each with a short summary, chance of precipitation and snow amount when NWS gives one, and the high or low;
- a "Next 12 h" strip: temperature and precipitation chance every 2 hours from the next hour, with 30% or more in blue and its type (snow, rain, mix, sleet, ice).

Sizes are in em only, so it scales with each screen. It's meant to be read across a room.

## Where each part comes from

| Part | API call | Rule |
|---|---|---|
| Forecast URLs for your spot | `/points/{lat},{lon}` | cached for a week in `~/.cache/weather-tile/` |
| Current conditions | `/stations/{id}/observations/latest` for the first three stations NWS lists for your spot | the first with a temperature from the last 3 hours wins; if none, the big number comes from this hour's forecast and the corner reads "forecast 3:00 PM Mon" |
| Alert pills | `/alerts/active?point={lat},{lon}` | skips Hazardous Weather Outlook, cancelled and ended alerts; one pill per kind of alert |
| Forecast rows | the `forecast` URL from `/points` | periods that have ended are dropped |
| Next 12 h | the `forecastHourly` URL from `/points` | type comes from the hour's short forecast |

Each request has a timeout (15 seconds by default) and one retry on a server error. If neither forecast can be read, or the copy it got is old enough that every period has ended, it prints nothing and exits 1, so the cron line below leaves the old tile in place and it turns stale.

## Install

1. Copy `weather-tile.py` to the server, for example `~/bin/`, and `chmod +x` it.
2. Config, `~/.config/weather-tile.conf`. Only `lat` and `lon` are required (the ones below are the NWS documentation's example point; put in your own):

   ```ini
   [weather]
   name = Home
   lat = 39.7456
   lon = -97.0892
   timezone = America/Chicago
   rows = 4          # use 3 if chartbeat says the tile didn't fit
   timeout = 15
   station =         # pin one observation station, e.g. KXYZ; blank = nearest
   user_agent = weather-tile/1.0 (chartbeat dashboard)
   ```

   NWS asks API users to put a way to reach them in the User-Agent. The default has none; add your own contact there if you want to follow that.
3. Try it and see what each source returned:

   ```
   ~/bin/weather-tile.py --report > /tmp/weather.html
   ```

4. Cron, every 30 minutes. It writes to a file first and pushes only if the script succeeded:

   ```
   */30 * * * * $HOME/bin/weather-tile.py > $HOME/.cache/weather-tile.html && chartbeat item set weather $HOME/.cache/weather-tile.html --html --title Weather --theme dark --stale-after 2h --quiet
   ```

## Sample and tests

`test_fixtures/` holds made-up responses in the API's documented shape: a snowy Monday afternoon with a Winter Weather Advisory until midnight, an observation from a fictional station, and one mixed rain-and-snow hour. `sample.html` is the tile they produce:

```
python3 weather-tile.py --config /dev/null --fixtures test_fixtures --lat 39.7456 --lon -97.0892 \
    --timezone America/Chicago --now 2026-12-14T15:20:00-06:00 --report > sample.html
python3 -m unittest test_weather_tile.py
```

The tests cover the full tile, no station reading and no alerts, nothing readable (no output, exit 1), an old cached copy, and a missing location.
