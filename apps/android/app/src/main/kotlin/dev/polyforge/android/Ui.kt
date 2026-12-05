package dev.polyforge.android

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The shell's building blocks (AND4 redesign). Spacing: 16 dp page margin, 12 dp between blocks, 8 dp inside. */
object PfSpace {
    val page = 16.dp
    val block = 12.dp
    val inner = 8.dp
}

@Composable
fun PfIcon(icon: ImageVector, tint: Color = LocalPf.current.muted, size: Dp = 20.dp, desc: String? = null) =
    Icon(icon, contentDescription = desc, tint = tint, modifier = Modifier.size(size))

/** Page title row: optional back arrow, title, actions on the right; a hairline under it. */
@Composable
fun PfTopBar(title: String, onBack: (() -> Unit)? = null, actions: @Composable RowScope.() -> Unit = {}) {
    val p = LocalPf.current
    Column(Modifier.fillMaxWidth().background(p.canvas)) {
        Row(Modifier.fillMaxWidth().height(56.dp).padding(start = if (onBack != null) 4.dp else PfSpace.page, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically) {
            if (onBack != null) IconButton(onClick = onBack, modifier = Modifier.semantics { contentDescription = "返回" }) {
                PfIcon(Symbols.ArrowBack, p.text, 24.dp)
            }
            Text(title, style = MaterialTheme.typography.titleLarge, color = p.text, modifier = Modifier.weight(1f).padding(start = if (onBack != null) 4.dp else 0.dp))
            actions()
        }
        HorizontalDivider(color = p.line, thickness = 1.dp)
    }
}

/** An icon action in the top bar, found by its label (content description). */
@Composable
fun PfBarAction(icon: ImageVector, label: String, onClick: () -> Unit) {
    IconButton(onClick = onClick, modifier = Modifier.semantics { contentDescription = label }) { PfIcon(icon, LocalPf.current.dim, 24.dp) }
}

/** A card: surface, 1 dp line, 8 dp radius. */
@Composable
fun PfCard(modifier: Modifier = Modifier, onClick: (() -> Unit)? = null, padding: PaddingValues = PaddingValues(PfSpace.page),
           content: @Composable ColumnScope.() -> Unit) {
    val p = LocalPf.current
    Surface(shape = PfShapes.card, color = p.surface, border = BorderStroke(1.dp, p.line), modifier = modifier.fillMaxWidth()) {
        Column((if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier).padding(padding), content = content)
    }
}

@Composable
fun PfPrimary(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, icon: ImageVector? = null, enabled: Boolean = true) {
    val p = LocalPf.current
    Button(onClick = onClick, enabled = enabled, shape = PfShapes.control, modifier = modifier.heightIn(min = 48.dp),
        colors = ButtonDefaults.buttonColors(containerColor = p.blue, contentColor = p.onBlue, disabledContainerColor = p.hover, disabledContentColor = p.muted),
        contentPadding = PaddingValues(horizontal = 18.dp)) {
        if (icon != null) { PfIcon(icon, if (enabled) p.onBlue else p.muted, 20.dp); Spacer(Modifier.width(8.dp)) }
        Text(text, style = MaterialTheme.typography.labelLarge)
    }
}

@Composable
fun PfSecondary(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, icon: ImageVector? = null, enabled: Boolean = true) {
    val p = LocalPf.current
    OutlinedButton(onClick = onClick, enabled = enabled, shape = PfShapes.control, modifier = modifier.heightIn(min = 48.dp),
        border = BorderStroke(1.dp, p.line), colors = ButtonDefaults.outlinedButtonColors(containerColor = p.surface, contentColor = p.text),
        contentPadding = PaddingValues(horizontal = 18.dp)) {
        if (icon != null) { PfIcon(icon, p.dim, 20.dp); Spacer(Modifier.width(8.dp)) }
        Text(text, style = MaterialTheme.typography.labelLarge)
    }
}

@Composable
fun PfLink(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, color: Color = LocalPf.current.blue) {
    TextButton(onClick = onClick, enabled = enabled, modifier = modifier, shape = PfShapes.control,
        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp)) {
        Text(text, style = MaterialTheme.typography.labelLarge, color = if (enabled) color else LocalPf.current.muted)
    }
}

enum class Tone { Neutral, Blue, Green, Amber, Red }

@Composable
fun toneColors(t: Tone): Pair<Color, Color> {
    val p = LocalPf.current
    return when (t) {
        Tone.Neutral -> p.sub to p.dim
        Tone.Blue -> p.blueBg to p.blue
        Tone.Green -> p.greenBg to p.green
        Tone.Amber -> p.amberBg to p.amber
        Tone.Red -> p.redBg to p.red
    }
}

/** A small tag (「明文」, connection mode, 「已被移除」). */
@Composable
fun Tag(text: String, tone: Tone = Tone.Neutral, icon: ImageVector? = null) {
    val (bg, fg) = toneColors(tone)
    Row(Modifier.background(bg, PfShapes.badge).padding(horizontal = 6.dp, vertical = 2.dp).semantics { contentDescription = "badge-$text" },
        verticalAlignment = Alignment.CenterVertically) {
        if (icon != null) { PfIcon(icon, fg, 14.dp); Spacer(Modifier.width(3.dp)) }
        Text(text, style = MaterialTheme.typography.labelSmall, color = fg)
    }
}

@Composable
fun StatusDot(color: Color) = Box(Modifier.size(8.dp).background(color, CircleShape))

/** A muted heading over a group of cards/rows. */
@Composable
fun SectionLabel(text: String) {
    Text(text, style = MaterialTheme.typography.labelMedium, color = LocalPf.current.muted,
        modifier = Modifier.padding(start = 4.dp, top = PfSpace.block, bottom = 6.dp))
}

/** A row inside a settings card: icon, title + optional note, trailing control. */
@Composable
fun SettingRow(title: String, note: String? = null, icon: ImageVector? = null, onClick: (() -> Unit)? = null, enabled: Boolean = true,
               modifier: Modifier = Modifier, trailing: @Composable () -> Unit = {}) {
    val p = LocalPf.current
    Row((if (onClick != null && enabled) modifier.clickable(onClick = onClick) else modifier).fillMaxWidth().heightIn(min = 56.dp)
        .padding(horizontal = PfSpace.page, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        if (icon != null) { PfIcon(icon, if (enabled) p.dim else p.muted, 22.dp); Spacer(Modifier.width(14.dp)) }
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = if (enabled) p.text else p.muted)
            if (note != null) Text(note, style = MaterialTheme.typography.bodySmall, color = p.muted)
        }
        trailing()
    }
}

@Composable
fun RowDivider(inset: Dp = PfSpace.page) = HorizontalDivider(Modifier.padding(start = inset), color = LocalPf.current.line, thickness = 1.dp)

/** An inline message (notice, warning, error) with an optional action. */
@Composable
fun Notice(text: String, tone: Tone = Tone.Blue, icon: ImageVector = Symbols.Info, desc: String? = null, modifier: Modifier = Modifier,
           action: (@Composable () -> Unit)? = null) {
    val (bg, fg) = toneColors(tone)
    Row(modifier.fillMaxWidth().background(bg, PfShapes.card).padding(start = 12.dp, end = 4.dp, top = 10.dp, bottom = 10.dp)
        .let { m -> if (desc != null) m.semantics { contentDescription = desc } else m },
        verticalAlignment = Alignment.Top) {
        PfIcon(icon, fg, 20.dp)
        Spacer(Modifier.width(10.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = if (tone == Tone.Blue) LocalPf.current.text else fg,
            modifier = Modifier.weight(1f).padding(end = 8.dp, top = 0.dp))
        action?.invoke()
    }
}

/** A centred state (empty list, waiting, error): a round icon, title, text, actions stacked full width. */
@Composable
fun CenterState(icon: ImageVector, title: String, body: String?, tone: Tone = Tone.Neutral, modifier: Modifier = Modifier,
                bodyDesc: String? = null, actions: @Composable ColumnScope.() -> Unit = {}) {
    val (bg, fg) = toneColors(tone)
    Column(modifier.fillMaxWidth().padding(horizontal = 28.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.size(64.dp).background(bg, CircleShape), contentAlignment = Alignment.Center) { PfIcon(icon, fg, 30.dp) }
        Spacer(Modifier.height(18.dp))
        Text(title, style = MaterialTheme.typography.titleLarge, color = LocalPf.current.text, textAlign = TextAlign.Center)
        if (body != null) {
            Spacer(Modifier.height(8.dp))
            Text(body, style = MaterialTheme.typography.bodyLarge, color = LocalPf.current.muted, textAlign = TextAlign.Center,
                modifier = if (bodyDesc != null) Modifier.semantics { contentDescription = bodyDesc } else Modifier)
        }
        Spacer(Modifier.height(24.dp))
        Column(Modifier.widthIn(max = 360.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp), content = actions)
    }
}

@Composable
fun Busy(text: String, desc: String? = null) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = LocalPf.current.blue)
        Spacer(Modifier.width(12.dp))
        Text(text, style = MaterialTheme.typography.bodyLarge, color = LocalPf.current.dim,
            modifier = if (desc != null) Modifier.semantics { contentDescription = desc } else Modifier)
    }
}

/** A host address in monospace. */
@Composable
fun Address(text: String, color: Color = LocalPf.current.muted, modifier: Modifier = Modifier) =
    Text(text, style = PfType.mono, color = color, modifier = modifier)

/** Bordered box for code-like content. */
fun Modifier.pfOutline(color: Color) = this.border(1.dp, color, PfShapes.card)
