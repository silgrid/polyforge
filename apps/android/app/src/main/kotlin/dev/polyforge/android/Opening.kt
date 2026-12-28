package dev.polyforge.android

// Nothing in flight is cancelled: a cancelled login or claim would lose its credential. Each wait remembers the `turn`
// it began in.
class Opening(private val load: PageLoad) {
    var turn = 0; private set
    private var target: String? = null
    var pageReady = false; private set
    private var pageFailed = false

    private val downloading get() = load.inPagePhase && !pageFailed

    fun current(turn: Int) = turn == this.turn

    fun open(host: String, shell: String?, held: Boolean): Int? {
        target = host
        turn++
        return if (shell == host && held && (pageReady || downloading)) null else turn
    }

    fun pairing(): Int = ++turn

    fun entered(host: String): Int { target = host; return ++turn }

    fun leave() {
        turn++
        if (!downloading) load.cancel()
    }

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

    fun failed(shell: String?, watching: Boolean): Boolean {
        pageReady = false; pageFailed = true
        if (shell != target) return false
        if (!watching) load.cancel()
        return watching
    }
}
