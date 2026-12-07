
## v0.3.0, a phone's page reaches the screen's bottom edge (polyforge#366, rc.2)

Under a session's composer, a phone showed a band in another colour: in
the Android app, the app's own background behind the navigation bar; in
the iPhone app and an installed PWA, the page's canvas in the bottom
safe area. Now the strip under the page takes the colour of what ends
above it: the composer's (or an open side panel's) surface, or the
canvas on the data pages.

- The Android app (0.3.0-rc.2, versionCode 9) lays its WebView under the
  navigation bar once the page says it pads its own bottom (the bridge's
  new `onBottomInset`), and tells the page the bar's height (0 while the
  keyboard covers it). A page that never says so keeps the WebView above
  the bar, as before.
- The page reads one bottom safe area, the browser's or the app's
  (`--pf-safe-bottom`), for every bottom padding it had for the iPhone's
  home indicator, so the drawer, panels, dialogs and the image viewer
  keep clear of the Android navigation bar as they do of the indicator.

Nothing to do on upgrade; install the new Android app to get it there.
Rolling back: an rc.1 host page in the new app never calls
`onBottomInset`, so the app keeps the WebView above the bar; the rc.2
page in an rc.1 app finds no `onBottomInset` and gets no inset, which
is the old look with the band.
