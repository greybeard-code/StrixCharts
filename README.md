# StrixCharts

<img src="frontend/public/owl-192.png" width="96" align="right" alt="StrixCharts owl">


Free order flow charts: Binance USDT-M futures (history, replay, live), and any market from
[your own trade files](#your-own-data) (history and replay).

Footprint candles, big trades, volume / delta / CVD, VWAP, volume profiles, moving averages, drawing tools and a
bar-by-bar replay for both; live charts, an order book ladder (DOM) and a liquidity heatmap (beta) for the Binance
symbols (BTCUSDT, ETHUSDT and SOLUSDT). It runs on your own computer and shows in your web browser.
No account, no subscription, nothing to install system-wide.

It can also chart **NQ and MNQ futures** from tick data files you already have (history and replay; see
[Futures from your own files](#futures-nq-mnq-from-your-own-files)).

Made by Strix Systems: videos on order flow trading at **[youtube.com/@strix.systems](https://www.youtube.com/@strix.systems)**.
The **Help** link at the bottom of the app opens this guide.

Download and source code: **[github.com/strix-systems/StrixCharts](https://github.com/strix-systems/StrixCharts)**. Free to use, change and share,
but not to sell (see [Licence](#licence)).

StrixCharts is free. If you want to support my work, you can leave a tip at **[ko-fi.com/strixsystems](https://ko-fi.com/strixsystems)**.

## What you need

- A Windows 10 or 11 computer with an internet connection and a web browser (Edge, Chrome or Firefox). A Mac or a
  Linux computer may work too, but that is not verified (see [On a Mac](#on-a-mac)).
- About 400 MB free disk space to start, plus roughly 5-12 MB for every day of BTC data you look at.
- For the Binance symbols: access to Binance from your country (see [Limits](#limits)). Your own trade files need
  no internet connection once the app is set up.

You do not need Python, Node.js or any programming knowledge. On Windows and on a Mac you never have to type
anything in a terminal.

## Start it

1. Download the app as a zip: on [its GitHub page](https://github.com/strix-systems/StrixCharts) click the green **Code** button, then **Download ZIP**.
   Unzip it into a folder of your own, for example `StrixCharts` in your Documents folder. Do not run it from inside the zip.
2. Open that folder and start the app the way your computer needs (see [On Windows](#on-windows),
   [On a Mac](#on-a-mac) or [On Linux](#on-linux) below). A window opens.
3. The first start takes a minute or two: it downloads a private copy of Python into this folder (the `.tools` and
   `.venv` folders, about 300 MB). Later starts take a few seconds.
4. Your browser opens at **http://localhost:8765** with the app. (If it does not, open that address yourself. If
   another program already uses that address, the app takes the next free one, 8766 and so on, and the window
   shows which.)
5. Keep the window open while you use the app. To stop the app, close the window.

If something goes wrong, the window says what failed in plain words. The usual cause is no internet connection
during the first start: connect and start the app again. If it keeps failing, delete the `.venv` and `.tools`
folders in the app's folder and try again.

To remove the app, close the window and delete the folder. Nothing else was changed on your computer.

### On Windows

Double-click **`Start.bat`**. A black window opens.

- Windows may warn you the first time, because the file came from the internet and is not signed: on a blue
  "Windows protected your PC" box click **More info**, then **Run anyway**; on a "Security Warning" box click **Run**.
- If something goes wrong, the black window waits for a key before it closes.

### On a Mac

> **Not verified by Strix Systems.** The Mac and Linux start (`Start.command`, `start.sh`) was contributed by a
> user of the app and tested by them on a Mac with an Apple processor. StrixCharts is built and tested on Windows:
> on a Mac or on Linux it may not work, and I cannot help with problems there yet.

Double-click **`Start.command`**. A Terminal window opens.

- The first time, macOS says it could not check the file, because it came from the internet and is not signed:
  click **Done**, open **System Settings**, then **Privacy & Security**, scroll down and click **Open Anyway** next to
  "Start.command", and confirm. After that a double-click is enough.
- If a double-click opens the file in a text editor instead, open **Terminal** (in Applications, Utilities), type
  `bash` followed by a space, drag `start.sh` from the app's folder into the Terminal window and press Enter.
- To stop the app, close the Terminal window (or press Control-C in it).

### On Linux

Not verified either (see the note under [On a Mac](#on-a-mac)); nobody has tested it on Linux yet.

Open a terminal in the app's folder and type `bash start.sh`. To stop the app, close the terminal or press Ctrl+C.

On a Mac or Linux computer that already has [uv](https://docs.astral.sh/uv/) or Python 3.12 to 3.14, the start
uses that instead of downloading its own Python (see [For developers](#for-developers)).

## First steps

1. Pick a symbol (BTCUSDT), a day, for example **10 Oct 2025** in both From and To (the buttons open a calendar), and press **Load**.
   The first time a day is downloaded from Binance's free archive (a few seconds to a minute); after that it is instant.
2. Scroll on the chart to zoom, drag to move through time, and click the timeframe buttons (5s to 1d).
3. The app starts with the candles only. Switch on what you want: **Volume**, **Delta** and **CVD** panes,
   **Footprint** (what traded at every price inside each candle), **Big trades**, **VWAP**, **Profiles**, **MA**.
4. In the **History | Replay | Live** switch, press **Replay**, click a candle, and press **Play** to watch the day
   happen again. **History** takes you back.
5. Press **Live** to follow the market right now, then **DOM** for the order book (DOM and Heatmap only appear in live; NQ / MNQ have both in a replay too).

Everything you set is in the address bar of the browser, so a bookmark brings back exactly the same view, with the
same features switched on.

## Features

- **History**: any day since the symbol was listed (up to 31 days at once), downloaded once from Binance's free
  archive and kept on your disk, or read from your own trade files. Timeframes from 5 seconds to 1 day.
- **Volume, Delta and CVD** panes under the chart: buy and sell volume, buy minus sell per candle, and the running
  total of that (cumulative volume delta) drawn as candles.
- **Footprint**: every candle split into price rows showing what was sold and bought at market at each price, with
  imbalances and the busiest price (point of control) marked.
- **Big trades**: big aggressive orders as bubbles (green = buyers, red = sellers, bigger = larger order). Hover one
  for its details.
- **VWAP**: the volume-weighted average price per day or over a rolling window, with up to three bands.
- **Profiles**: volume at each price per day, for the visible part of the chart, or for a range you draw, with value
  area and point of control; untested points of control can be extended until price returns.
- **Moving averages**: up to 4, simple or exponential, any period and colour (EMA 20 and EMA 50 to begin with).
- **Drawing tools**: trend line, horizontal line, horizontal ray, rectangle, measure (price, %, ticks, time,
  volume and delta between two points), long / short position (entry, target and stop with reward : risk) and text note, each with its own style (colour, thickness, solid / dashed / dotted,
  fill, font size), snapping to the candles. Saved per symbol.
- **Your own data**: order flow from trade files on your disk (any market, for example NQ futures from Databento),
  in history and replay. See [Your own data](#your-own-data).
- **Replay**: pick a moment and watch the market play back as it happened, at 1x to 300x, with nothing from the
  future on the chart. Works for today too, and for your own trade files.
- **Live**: the chart moves with every trade, on every timeframe, and fills in the earlier part of today by itself.
- **DOM** (order book ladder, live; and in a replay of NQ / MNQ when you have depth files): resting bids and asks per price next to the chart, with recent buying and
  selling and today's volume per price.
- **Heatmap (beta)** (live; and in a replay of NQ / MNQ when you have depth files; off until you switch it on): the resting orders of the order book over time, behind
  the candles. Brighter = more size waiting at that price.
- **Text size**: Small to Extra large for everything at once.
- **Time zone**: show times in UTC, New York, Chicago, London and others, or your computer's own.
- **Saved views**: the address bar always holds what you are looking at; bookmark it to come back to the same view.

The [feature guide](#feature-guide) further down explains each one in detail.

## Futures (NQ, MNQ) from your own files

This is separate from [Your own data](#your-own-data) (CSV trade files, any market, added in the app's Local data dialog): NQ and MNQ are read
in place from tick Parquet files you point the app at, and have trading-session days and a replay order book.

If you have tick data for E-mini and Micro E-mini Nasdaq-100 futures as Parquet files, StrixCharts reads them in place
and shows **NQ** and **MNQ** next to the crypto symbols, in history and replay, with every tool (footprint, big trades,
volume / delta / CVD, VWAP, profiles, drawings). Without a data folder the two symbols are simply not offered.

- **Point it at the folder** with the `STRIX_DATA_ROOT` environment variable (`BACKTESTER_DATA_ROOT` is used if that is
  not set), or put the folder's path on the first line of a file called `data_root.txt` next to `Start.bat` / `start.sh`.
  The start window says whether the folder was found.
- **Layout and columns**: `<folder>/<year>/<SYMBOL>-<year>_L1/<YYYYMMDD>.parquet` (the same without the year folder also
  works), one file per US/Eastern calendar day, with the columns `Timestamp` (ns), `MarketDataType`
  (0 = ask quote, 1 = bid quote, 2 = trade; other values are ignored), `Price` and `Volume`. Files stamped with the
  Parquet key `replay_importer.timestamps = UTC` are read as UTC; files without it are read as Eastern wall-clock time.
- **Your files are only read, never changed or deleted.** What the app builds from them (the same compact days as for
  Binance, about 4-10 MB each) goes to `data/days/`. The first load of a day takes 1 to 10 seconds.
- **Who bought and who sold**: the files have no aggressor flag, so each trade is classed from the quotes: at or above
  the ask = buyer, at or below the bid = seller. A trade on a crossed or missing quote uses the tick rule (up from the
  previous price = buy, down = sell, unchanged = same as before). That is a model, not the exchange's own flag; the count
  of such trades is in each day's `meta.json` (typically 1 to 3 a day).
- **Trading sessions**: the data is stored per UTC day (built from the two Eastern-day files that overlap it), but the
  things that restart "every day" follow the trading session, which runs from 18:00 US/Eastern to 18:00 the next day
  (22:00 UTC in summer, 23:00 UTC in winter, Sunday evening belongs to Monday): the **session VWAP**, the **daily CVD
  reset** and the **per-day profiles**. The first session of a loaded range is partial if it began before the first loaded
  day. Candle times stay UTC (a 4h or 1d candle does not start at the session start), and the big-trade filter
  ("the biggest 0.1% of the day's orders") still counts per UTC day.
- **Weekends and days without trades** show as empty days.
- **Gaps and rolls are marked on the chart.** An amber line with "No trades for 12 min" shows a silence of 10 minutes or
  more (the market's own daily break and the weekend are left out, so early closes on holidays do show). A blue dashed line
  with "Roll +250.00 (+1.00%)" shows where the price steps by 0.3% or more within 5 minutes where one day's file ends and
  the next begins: there the data changes contract. A roll that falls in a weekend close, or a smaller step, is not marked.
  In a replay a mark appears when the replay clock reaches it. The same lists are in each day's `meta.json`.
- **Contracts are not adjusted**: a range across a quarterly roll shows a price jump, and VWAP and profiles across it
  mix two contracts. Load ranges inside one contract when that matters.
- **Untested POCs** are checked against everything after the loaded range, up to the newest day in your files (the
  highest and lowest price of each hour). The first check after a long stretch reads the files and can take a while (the
  lines may show as untested until it is done); the result is kept in `data/after/`. Prices are not adjusted across a roll.
- **No live mode** for these symbols (no live feed).
- **DOM in a replay (needs depth files)**: if `<folder>/<year>/<SYMBOL>-<year>_L2/<YYYYMMDD>.parquet` files exist next to the
  tick files (one per US/Eastern day, columns `Timestamp` (ns), `MarketDataType` (0 = ask, 1 = bid), `Operation`
  (0 = add, 1 = update, 2 = remove), `Position` (0 to 9, 10 = pushed out of the book), `Price` and `Volume`, each file
  starting with a full snapshot), the **DOM** button works in a replay: press **Replay**, start somewhere, switch DOM on.
  The book is followed position by position, as the files define it, and shown as it stood at the end of the second before
  the replay clock. The first time a day is opened the app builds its book (up to about 30 seconds; the panel shows
  the progress) and keeps it in `data/book/`.
  - **Only 10 levels a side**, so the grouping starts at one tick, and the heatmap is a thin band around the price.
  - **The heatmap (beta) fills as the replay plays**, from where it started, one column per second of the book as it
    stood then (not in History, and it starts empty again when you start another replay).
  - **Coverage is patchy**: where the files say nothing for 60 seconds or more (a hole in the recording, the daily break,
    a day without depth files) the panel says "No order book data in the files for this time".
  - A last trade can sit a few ticks outside the quotes: the book is a snapshot at the end of a second, not tick by tick.

## Limits

- **Downloads are Binance USDT-M futures only**, and only BTCUSDT, ETHUSDT and SOLUSDT. No spot, no other
  exchanges. Other markets work from [your own trade files](#your-own-data) (CSV), in history and replay: no live mode
  and no order book. NQ and MNQ come from your own tick Parquet files only (see [Futures from your own files](#futures-nq-mnq-from-your-own-files)).
- **Binance is blocked in some countries** (for example the USA). If Binance does not
  answer from where you are, the app says so. Days already downloaded keep working; a VPN is your own decision
  and responsibility.
- **History and replay move in one-second steps.** The free daily archive is stored per second, so a replay
  shows each second at once. Live mode moves with every single trade.
- **No order book history.** Binance does not give out past order books for free, so the DOM ladder and the
  liquidity heatmap work in live mode only (NQ / MNQ: both also work in a replay, if you have depth files).
- **The heatmap only covers the live session** (or, for NQ / MNQ, the replay): from the moment you pressed Live or started the replay (or switched symbol) until now.
  Closing the browser tab, restarting the app or changing symbol starts it empty again.
- New days appear in Binance's archive the next morning (usually 07:00-08:30 UTC). Until then live mode fetches
  that time trade by trade, which takes a while for a busy day (the live bar shows the progress).
- Times are shown in UTC unless you choose another time zone in the settings (the gear button). Days always start
  at 00:00 UTC, whatever the time zone: 1d candles, the daily VWAP, the daily CVD reset and the daily profiles. (NQ and MNQ are
  the exception: their session VWAP, daily CVD reset and daily profiles follow the trading session, 18:00 US/Eastern.)
- The app is for looking at the market. It cannot place orders and it never asks for a Binance account or keys.

## Where your data goes

The setup tool that the first start downloads (uv, from its official GitHub release page) is checked against a
checksum written into `Start.bat` (and `start.sh`) before anything from it is run; uv in turn checks the Python it
downloads.

Everything stays in the app's folder on your computer. Nothing is sent anywhere except the requests for market
data to Binance (data.binance.vision for the archive, fapi / fstream.binance.com for live). Your own trade files
are only read from your disk: nothing from them leaves your computer, and for a local symbol the app asks Binance
nothing.

| Folder | What it is |
|---|---|
| `data/days/` | The days, converted (about 4-12 MB per BTC day; NQ and MNQ days are built from your files). Safe to delete: they are made again when needed. |
| `data/live/` | Trades fetched live for days the archive does not have yet. Deleted by itself once the archive is in. |
| `data/drawings/` | Your drawings, one file per symbol. Keep this one. |
| `data/local_symbols.json` | Your local data symbols (name, folder, tick size). Keep this one too. |
| `data/local/` | Notes on which days your trade files hold. Safe to delete: the files are read again. |
| `data/client_errors.log` | Technical details if something failed in the page (helps fixing it). Safe to delete. |
| `.venv/`, `.tools/` | The private copy of Python made by the first start. Deleted = set up again at the next start. |
| `web/` | The app the browser loads (ready made). |
| `server/` | The part that downloads and prepares the data. |

To free disk space, close the app and delete folders inside `data/days`, or the whole `data` folder except
`data/drawings`.

## Your own data

StrixCharts can show order flow from trade files on your own disk, for any market: every feature of history mode
works (footprint, delta, CVD, big trades, VWAP, profiles, drawings), and so does replay. Live mode is for Binance
symbols only.

1. Press the **+** button next to **Symbol**.
2. Paste the **folder** that holds the files and press **Check folder**. The app shows how many files it found and
   the first trades as it reads them, so you can see that times, prices and sides come out right.
3. Give it a **name** (for example NQ), the **tick size** (the smallest price step; Check folder suggests one) and
   the **value of 1 point** (money per 1.00 of price for one contract: NQ 20, MNQ 2, ES 50; 1 if you do not need it).
4. Press **Save**. The symbol appears in the Symbol list under "Local data". Pick the days and press **Load**.

Your files are only read, never changed. The first time a day is loaded it is converted and kept in `data/days`
(a few MB per day), so the next load is instant; when a file changes, its days are converted again. Days without
trades (weekends, holidays) are skipped, so a range may include them; the status line at the bottom says which
days had none. A replay jumps over every stretch without trades of half an hour or more (a night, a weekend, a
session break) straight to the next trades.

### The file format

- **.csv** or **.csv.gz** files with a header row, all in one folder. Any file names, any number of files, any
  time span per file (one per day, one per month, one big file).
- One row per trade, in the order the trades happened, with these columns (other columns are ignored):

| Column | Accepted names | Values |
|---|---|---|
| Time | `timestamp`, `time`, `ts`, `datetime`, `ts_event` | `2025-06-02T13:30:00.123Z`, `2025-06-02 13:30:00` or a number: seconds, milliseconds, microseconds or nanoseconds since 1970 |
| Price | `price` | `21287.75` |
| Size | `size`, `qty`, `quantity`, `volume` | `2` |
| Aggressor | `side`, `aggressor`, `aggressor_side` | `buy` / `B` / `bid` = the buyer took the offer, `sell` / `S` / `A` / `ask` = the seller hit the bid |
| (or) | `is_buyer_maker` | `true` = the seller was the aggressor (as in Binance files) |

```
timestamp,price,size,side
2025-06-02T13:30:00.000Z,21287.75,2,buy
2025-06-02T13:30:00.001Z,21287.50,1,sell
```

- **Databento** trades files (schema "trades", CSV) work as they are: the app reads `ts_event`, `price`, `size`
  and `side`. If a file holds several contracts on one day (a continuous symbol around a roll), the most traded
  one is used for that day.
- The aggressor side is needed: without it there is no delta or footprint, so files without it are refused. Rows
  whose side is unknown are skipped.
- Times with `Z` or an offset such as `+02:00` are taken as they are. Times without one are read in the time zone
  you type in the dialog ("Source time zone", UTC by default, for example `America/New_York`).
- A date in a file name (`2025-06-02` or `20250602`) lets the app find the right file quickly; without one it
  reads every file once to see which days it holds.

To change the folder or the numbers later, press **+** again and **Edit**. **Remove** takes the symbol out of the
app; your files stay where they are.

## Feature guide

- Pick a symbol and a date range (UTC days, up to 31), then press **Load**. Each day of a Binance symbol is
  downloaded once from Binance's free archive (data.binance.vision) and kept in the `data` folder, so the next load
  is instant. A local symbol's days are read from [your own files](#your-own-data) instead.
- Times are shown in UTC, or in the **Time zone** you choose in the settings (the gear button): the time axis, the
  crosshair, the hover boxes, the clocks and the replay start box follow it. Wherever this guide says a day, a daily
  reset or "00:00 UTC", that stays UTC whatever time zone is shown.
- Switch timeframes with the buttons (5s to 1d). The visible time window is kept.
- Panes under the chart: **Volume** (buy volume green, sell volume red, stacked), **Delta** (buy minus sell
  per candle) and **CVD** (cumulative volume delta, drawn as candles with the real intrabar high/low).
  Click the pane buttons to show or hide them; drag the line between panes to resize.
  **CVD** can run from the start of the loaded range or reset at 00:00 UTC every day (the small ▾ next to **CVD**).
- **Footprint** (button in the toolbar) turns every candle into bid x ask volume per price row:
  - left number = volume sold at market (hitting the bid), right number = volume bought at market (lifting the ask),
  - bold coloured numbers with a bar on the cell edge = imbalance: one side is at least the chosen
    percentage (300% by default) of the other side, diagonally (ask vs the bid one row lower, bid vs the ask one row higher),
  - amber box = point of control (the row with the most volume in that candle),
  - zoomed out it becomes bid/ask bars per row, and plain candles when candles are very narrow,
  - **Row** sets the price height of each row; **Auto** picks a size that fits the zoom level.
- **Big trades** (the small arrow next to the button opens the settings) shows big aggressive orders as bubbles:
  - an order = all fills on one side in the same millisecond, drawn at its average price and exact time,
  - green = aggressive buyer, red = aggressive seller; bigger and more opaque = bigger order,
  - filled circle = filled in one print at one price; hollow circle = built from several fills (it swept price levels),
  - Automatic filter: Low / Medium / Strong = the biggest 0.05% / 0.01% / 0.005% of each UTC day's orders (in a replay: of the day so far),
  - Manual filter: a minimum and optional maximum size (orders under the stored minimum are not kept),
  - hover a bubble to see its size, price range, number of fills and time to the millisecond.
- **VWAP**: Session (resets 00:00 UTC) or Rolling (last N minutes / hours / days), with switchable
  ±1σ, ±2σ, ±3σ bands (volume-weighted standard deviation). Computed exactly from every traded price.
- **Profiles** (▾ opens the settings, ✎ draws a custom one):
  - types: Volume, Bid/Ask (sell then buy volume in one bar), Delta, and Delta+Vol (volume to the right and delta
    to the left of one shared spine, green = more buying, red = more selling, delta on its own scale),
  - periods: each UTC day, the visible range (right edge, follows scrolling), and custom profiles:
    press ✎ and drag across the chart (Esc cancels),
  - bright blue = value area (70% by default), dark blue = outside, amber = POC, dotted lines = VAH / VAL,
  - "Extend untested POCs" (off by default): a POC line runs on until price trades there again; untested ones reach
    the right edge with an "nPOC" label. "Again" means up to now, today included: in history the app checks Binance's (NQ and MNQ: your files')
    candles after the loaded range too, so history and live agree,
  - Row size Auto: bars are always about 2 pixels high, at any zoom. POC / VAH / VAL of days and custom profiles
    use a fixed price resolution and do not move when you zoom. With a fixed row size, both use that size.
- **MA** (moving averages; ▾ opens the settings): up to 4 at once, each simple (SMA) or exponential (EMA), with
  its own period and colour, on the close of the candles of the timeframe you are on. EMA 20 and EMA 50 are set up
  to begin with (press **MA** to show them). They work in history, replay (only from what has happened so far) and live, and their values are in the
  legend. They do not take part in auto scale, so a slow average far from the price never squashes the candles.
- **Drawing tools** (the pencil at the top left of the chart opens them; it folds them away again): trend line, horizontal line, horizontal ray
  (runs to the right), rectangle, measure, long position, short position and text note.
  - pick a tool and click on the chart: lines, rectangles and the measure take two clicks (or one drag), the others one click.
    For a note, type the text and press Enter. After placing, the pointer is back,
  - **measure** (the ruler): click the first point, then the second (or drag). The box is blue when the second
    point is higher and red when it is lower, and its label says how far the second point is from the first: in
    price, % and ticks, in candles and time, and the volume and delta of the candles the box touches (both end
    candles included, so on a bigger timeframe the volume can be a little more). Volume and delta come from the
    candles on the chart: in a replay they only count what has played so far. It is saved, moved and reshaped like
    a rectangle; the style bar sets the two colours and the opacity,
  - **long / short position**: click at the entry price. A green zone runs to the target and a red zone to the
    stop. Drag the position to move it; drag the round handles (or the target / stop edge) to set the target, the
    stop, the entry and how far it reaches to the right. The labels show target and stop as a price, the distance
    in price, % and ticks, the money for the quantity, and the reward : risk ratio (R:R). In the style bar: zone
    colours and opacity, **Qty** (how many contracts or coins the money is for) and **Flip** (long to short and
    back). Target and stop sit on the symbol's tick size. For Binance symbols the money is in USDT; for local
    data it is the distance times the value of 1 point you gave the symbol,
  - click a drawing to select it, drag it to move it, drag an end or corner to reshape it, **Delete** removes it,
    double-click a note to change its text, Esc lets go,
  - a selected drawing shows a small style bar at the top left of the chart:
    lines (trend line, horizontal line, ray): colour, thickness 1 to 4 px, solid, dashed or dotted;
    rectangles: border colour, thickness, solid, dashed, dotted or no border, fill colour and fill opacity
    (lines and borders are always fully opaque);
    notes: colour, font size and bold. A new drawing starts with the style you last used for that tool
    (remembered in this browser); each drawing keeps its own style,
  - the magnet (on by default) puts a point in the middle of the candle under the mouse, where its wick is, and on
    that candle's open, high, low or close when you are within a few pixels of it. It works the same on every
    timeframe and with the footprint on (where it is the middle of the candle's column). Click it to turn snapping off,
  - line thickness is in screen pixels; notes, price tags and handles grow with the **Text** size,
  - the bin clears all drawings of the symbol; **Undo** brings them back for 10 seconds,
  - drawings belong to the symbol and sit at a price and a time, so they stay in place on every timeframe, in
    history, replay and live. They are saved in `data/drawings`, with their styles, and are still there after a
    restart.
- **Replay** plays a day back as it happened:
  - press **Replay** in the **History | Replay | Live** switch and click a candle (it starts at its open; Esc
    cancels), or type a date and time (in the time zone you chose in the settings, UTC to begin with; for example `10 Oct 2025 21:00:00`) and press **Start here**. Nothing on the chart changes until you pick a start; **Exit replay** brings back exactly what you
    had before: the same range, timeframe and view, or live mode if you came from live,
  - Play / Pause (Space), one candle forward (Right arrow), reset, 1x to 300x, changeable while it plays,
  - everything builds up second by second: candles, footprint, big trades, volume, delta, CVD, VWAP, profiles,
  - nothing on the chart uses data from after the replay moment,
  - local data: when the replay reaches a stretch without trades of half an hour or more (a night, a weekend, a
    session break), it jumps straight to the next trades, and so does the one-candle step,
  - the start point, speed and starting view are in the URL: the same link plays the same replay again,
  - today works too (for example this morning's session): it uses the trades live mode saved and first fetches
    whatever is missing from Binance (progress bar, Cancel). When the replay reaches the present it keeps up with it,
    and **Go live** switches straight to live mode.
- **Live** connects to Binance and moves with every trade (not in one-second steps): candles, footprint, big trades,
  volume, delta, CVD, VWAP and profiles, on every timeframe. It uses the same calculations as the replay.
  - the bar under the toolbar: green dot = connected (amber = reconnecting, red = not connected), the real delay
    to Binance, Binance's clock, and a countdown to the candle close next to the last price on the price axis,
  - the chart follows the newest candle. Scroll away and it stays where you are; **Latest** jumps back,
  - **Days back** = how many finished days before today to show. Finished days come from the archive as usual;
    only the time since the newest archive comes from Binance trade by trade,
  - pressing Live shows the chart within seconds: new trades in full detail, the rest of today from Binance's
    1-minute candles (exact candles, volume, delta, CVD and VWAP; only the CVD wicks inside a minute are unknown). Footprints, big trades and profiles of that
    time are then filled in the background, newest first. The live bar shows one short line (bar, hours done of
    how many, speed); hover over it or click it for a panel with the hour being fetched, time left, when the last
    hour's footprints are ready, and Binance's request count, updated every second. **Fill last** sets how far back
    (4 hours by default, or the whole gap). Once nothing is missing, the menu and progress bar make way for a check mark
    (hover it for what it means). Until then that time is striped on the chart (the live bar shows the key) and the note in the stripes says what is incomplete,
  - filling stays within 90% of what Binance allows per minute, counted the way Binance counts it (it reports the
    weight used with every answer, other programs on your connection included, so they slow the filling down). The
    last 5% stays free for what the chart is waiting for (another symbol, the clock, 1-minute candles), so switching
    never waits behind the filling.
    If Binance ever answers "too many requests", all requests stop for as long as it asks. If Binance fails for a
    while, what already arrived is kept and filling carries on. Everything filled is saved in `data/live`,
    so a restart only fetches what is missing. Binance hands out single trades for the last 2 days only,
  - if the connection drops it says so, reconnects by itself and fetches exactly the missed trades,
  - when a new day's archive comes out (usually 07:00-08:30 UTC), that day switches over to it by itself,
  - if anything fails, the page says what failed in plain words and starts live over by itself, keeping your view
    (details for fixing it go to `data/client_errors.log`). If the same keeps failing it stops and says so,
  - Live is in the URL (`live=1`, days back, fill setting). If Binance does not allow your country, Live says so;
    history and replay keep working.
- **DOM** (order book ladder, live mode only; Binance does not provide order book history for free): a panel next
  to the chart, one row per price: **Sells** and **Buys** at market over a recent window (1, 5, 15 or 60 minutes),
  resting **Bids** and **Asks** now, and the **Volume** traded at that price today.
  - size bars behind the bids and asks, cells shaded by size, walls (a level at least 4 times the typical one and
    among the biggest on screen) in a stronger colour,
  - the last trade price highlighted; trades that just hit a price flash for a moment,
  - it keeps itself centred on the price; scroll it with the mouse wheel and it stays there until you press
    **Centre** or the C key,
  - price grouping per symbol (BTC 0.1 to 50, default 1; ETH 0.01 to 5, default 0.1; SOL 0.01 to 0.5, default 0.01),
  - the book comes from Binance's REST snapshot plus its 100 ms depth stream. If an update goes missing, the book is
    rebuilt from a new snapshot (the ladder says so meanwhile) instead of showing a wrong book.
- **Heatmap (beta)** (liquidity heatmap, live mode or an NQ / MNQ replay with depth files, off by default; ▾ opens the settings). It is an early
  version: it works, but is not very usable yet. It shows the resting orders of the order book over time, drawn
  behind the candles. Brighter = more size waiting at that price; walls show as bright amber lines.
  Big trade bubbles, averages and drawings stay on top.
  - **Liquidity contrast** sets how bright the smaller resting orders are (higher shows more of the book),
    **Top contrast** how soon the biggest ones reach full brightness (higher makes more levels stand out),
  - it only covers the time since live started: Binance has no free order book history. A dashed line and a note at
    the bottom of the chart mark where it starts. A new symbol, leaving live mode or reloading the page starts it again,
  - it is kept in memory with a fixed limit (about 10 MB): one column per second at first; when the limit is reached,
    neighbouring columns are merged, so it can run all day and older time just gets coarser,
  - the newest column is the book right now and reaches to the right edge of the chart.
- **Mode switch** (**History | Replay | Live**): History is the days you loaded; Replay plays them (or today) back;
  Live follows the market. From a replay, **History** goes to history (also when the replay started from live);
  **Exit replay** in the replay bar goes back to exactly where you came from. When a replay of today catches up with
  the present, **Live** (or **Go live**) carries on live.
- **Settings** (the gear at the right of the toolbar): **Text** size: Small, Normal, Large or Extra large. It changes all text together, buttons and bars,
  chart axes, legends, footprint numbers and labels, and is remembered in this browser.
- **Any window size**: the toolbar fits itself to the window (one row on a wide screen, two rows on a smaller one,
  with shorter labels). On a small screen, or with a large text size, the **☰** button at the top right shows and
  hides the timeframes, features and panes. Settings panels always open inside the window.
- Scroll to zoom, drag to pan. **Auto scale** (on by default): the price axis fits the candles in view as you scroll.
  Dragging the price axis stretches prices and turns auto scale off; double-click the price axis or press the small
  **Auto** button in its bottom corner to turn it back on. A new symbol or date range always starts with auto scale on.
- The page URL always holds the current view (symbol, dates, timeframe, visible window).
  Bookmark it or paste it later to get exactly the same view back.

Example: http://localhost:8765/?symbol=BTCUSDT&start=2025-10-10&end=2025-10-10&tf=1m

## Disk space

Each day is downloaded as a zip, converted, checked, and then the zip is deleted. What is kept per day:

- a 1-second footprint grid: buy and sell volume at every price for every second (all footprints and candles come from this),
- per-second bars (open/high/low/close, volume, delta),
- big orders with their exact time, size and price range: every order that is in the day's biggest 0.1% at the
  end of the day or at any earlier moment (a replay at 09:00 needs what was big by 09:00).

That is roughly 4-9 MB per BTCUSDT day (12 MB on a wild day like 2025-10-10).

## For developers

The server needs Python 3.13 (3.12 and 3.14 work too) with the packages in `requirements.txt`, in a `.venv` folder
next to them. The start scripts set that up by themselves:

```
Start.bat                # Windows: a private uv in .tools, Python 3.13 in .venv
./start.sh               # macOS / Linux (not verified): uv if installed, else venv + pip, else a private uv in .tools
./start.sh --uv          # set up with uv (yours, or a private one in .tools)
./start.sh --pip         # set up with python -m venv + pip (PYTHON=/path/to/python picks the Python)
./start.sh --no-browser  # any other option goes to the server
```

The route only matters while `.venv` is set up; delete `.venv` to set it up again another way. The scripts
reinstall by themselves when `requirements.txt` changes. To do it by hand:

```
uv venv --python 3.13 .venv && uv pip install -r requirements.txt        # with uv
python3.13 -m venv .venv && .venv/bin/pip install -r requirements.txt    # with pip (Windows: .venv\Scripts\pip)
.venv/bin/python -m server --no-browser                                  # http://localhost:8765
```

The frontend:

```
cd frontend
npm install
npm run build      # writes the built app to ../web
npm test          # engine tests, needs the app running with the test days loaded (see tests/engine.test.mjs)
                  # (ONLY=NQ,MNQ runs just the futures cases; session_test: node tests/session.test.mjs)
npm run dev        # live-reload dev server on :5173 (run the Python server too)
```

The futures reader has tests on small generated files (no real data needed): `python -m pytest tests/test_repo.py`
(install pytest in the app's `.venv` first).

The browser tests drive a headless Edge or Chrome from its standard install folder on Windows, macOS or Linux;
set `STRIX_BROWSER` to the browser's executable to use another one. `tests/standin/suite.sh` runs in Git Bash on Windows or in bash on Linux.

Local data: `python -m tests.local_data_test [a Databento trades file]` builds days from small sample files in every
accepted layout (and from the real file, compared with its CSV) in a temporary data folder. `ORDERFLOW_DATA_DIR`
points the app at another data folder, `ORDERFLOW_PORT` at another port.

Live tests: `python -m tests.live_hour_test BTCUSDT <day within the last 2 days> <hour>` fetches one hour the live
way and checks it against the archive. `tests/standin/suite.sh <BTCUSDT-aggTrades-2026-11-22.zip>` runs live mode
against a stand-in for Binance (needs numpy): mixed price decimals, a minute without connection, midnight, a new
archive while live, a replay of today that catches up and goes live, the request limit (95%, other programs,
"too many requests", failures) and a replay fetch that is cancelled or fails halfway. `node tests/book_check.mjs`
(app started with `ORDERFLOW_TEST=1`) checks the order book against Binance's own (REST snapshot rolled forward with
its depth stream), a missed update, a lost change and a symbol switch.

## Licence

StrixCharts is free under the MIT licence with the [Commons Clause](https://commonsclause.com/): you may use, copy,
change and share it, also at work, but you may not sell it, or a product or service whose value comes mainly from
it. The full text is in the `LICENSE` file next to `Start.bat` and `start.sh`. The source code is public, but because of that one
condition this is not "open source" in the official sense.

Charts by [TradingView Lightweight Charts](https://www.tradingview.com/lightweight-charts/) (Apache License 2.0,
© TradingView, Inc.).
