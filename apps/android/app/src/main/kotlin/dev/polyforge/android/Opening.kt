package dev.polyforge.android

/**
 * Which open of a host the screen follows. A login, the node or a pairing answers seconds after the tap; meanwhile the user
 * may be elsewhere, and the WebView may still hold the previous host's page. Nothing in flight is cancelled (a cancelled
 * login or claim would lose its credential): each wait remembers the `turn` it began in, and an answer to a turn that is
 * over leaves the screen alone. `shell`: the host the WebView's event came from.
 */
class Opening(private val load: PageLoad) {
    /** Leaving the page, a pairing and a finished host switch start a new one too. */
    var turn = 0; private set
    /** The host being opened or shown; the WebView may still hold the one before. */
    private var target: String? = null
    /** The page in the WebView started and has not failed since. */
    var pageReady = false; private set
    /** Nothing is downloading any more. */
    private var pageFailed = false

    private val downloading get() = load.inPagePhase && !pageFailed

    fun current(turn: Int) = turn == this.turn

    /** `held`: the host's login is still in the WebView. null: the page is kept, because it is there or still downloading. */
    fun open(host: String, shell: String?, held: Boolean): Int? {
        target = host
        turn++
        return if (shell == host && held && (pageReady || downloading)) null else turn
    }

    /** The host is not known yet: `entered` once it is. */
    fun pairing(): Int = ++turn

    fun entered(host: String): Int { target = host; return ++turn }

    /** A page already downloading goes on, an open that has not got that far is given up. */
    fun leave() {
        turn++
        if (!downloading) load.cancel()
    }

    /** Whether the end of `host`'s login concerns the screen: its page is in the WebView and no other host is being opened. */
    fun reads(host: String, shell: String?) = shell == host && target == host

    fun navigation(shell: String?, gen: Int) {
        pageReady = false; pageFailed = false
        if (shell == target) load.navigation(gen)
    }

    fun document(shell: String?, gen: Int) { if (shell == target) load.document(gen) }

    fun script(shell: String?) { if (shell == target) load.script() }

    fun marker(shell: String?, gen: Int, m: PageLoad.Marker): PageLoad.Outcome {
        if (shell == target && load.marker(gen, m) == PageLoad.Outcome.Ready) pageReady = true
        return load.outcome
    }

    /**
     * `watching`: the page's screen is up. True when the user is to be told. In the host list the load is given up, so the next
     * open starts over; the previous host's page says nothing about the open in flight.
     */
    fun failed(shell: String?, watching: Boolean): Boolean {
        pageReady = false; pageFailed = true
        if (shell != target) return false
        if (!watching) load.cancel()
        return watching
    }
}
