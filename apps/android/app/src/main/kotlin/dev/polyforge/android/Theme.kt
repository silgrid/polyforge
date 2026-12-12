package dev.polyforge.android

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * The shell's look (AND4, owner: match the Polyforge host page): the host page's tokens from
 * V/desktop/src/renderer/style.css (:root and [data-theme='dark']) mapped onto Material 3; system font; 8 dp cards.
 * Tweak colours here (PfPalette), sizes in PfType, radii in PfShapes; screens only use MaterialTheme / LocalPf.
 */
@Immutable
data class PfPalette(
    val canvas: Color, val surface: Color, val sub: Color, val hover: Color,
    val text: Color, val dim: Color, val muted: Color, val line: Color,
    val blue: Color, val blueHover: Color, val blueBg: Color,
    val green: Color, val greenBg: Color, val amber: Color, val amberBg: Color, val red: Color, val redBg: Color,
    val onBlue: Color, val dark: Boolean,
)

val LightPalette = PfPalette(
    canvas = Color(0xFFF7F7F8), surface = Color(0xFFFFFFFF), sub = Color(0xFFF5F5F6), hover = Color(0xFFECECEF),
    text = Color(0xFF242428), dim = Color(0xFF49494F), muted = Color(0xFF616169), line = Color(0xFFDDDDDF),
    blue = Color(0xFF245BCE), blueHover = Color(0xFF1D4EB5), blueBg = Color(0xFFEDF2FC),
    green = Color(0xFF16644B), greenBg = Color(0xFFE6F6EE), amber = Color(0xFF8A4B07), amberBg = Color(0xFFFFF0D6),
    red = Color(0xFF9C3341), redBg = Color(0xFFFFEAEC), onBlue = Color.White, dark = false,
)

val DarkPalette = PfPalette(
    canvas = Color(0xFF1E1E20), surface = Color(0xFF1A1A1C), sub = Color(0xFF242426), hover = Color(0xFF2E2E31),
    text = Color(0xFFE8E8EB), dim = Color(0xFFC7C7CC), muted = Color(0xFFA7A7AF), line = Color(0xFF3B3B40),
    blue = Color(0xFFA4C2F4), blueHover = Color(0xFFC3D8FA), blueBg = Color(0xFF263348),
    green = Color(0xFF86D9B5), greenBg = Color(0xFF203C34), amber = Color(0xFFFFD188), amberBg = Color(0xFF45351D),
    red = Color(0xFFFFB4BF), redBg = Color(0xFF4A2931), onBlue = Color(0xFF10223F), dark = true,
)

val LocalPf = staticCompositionLocalOf { LightPalette }

private fun scheme(p: PfPalette): ColorScheme {
    val base = if (p.dark) darkColorScheme() else lightColorScheme()
    return base.copy(
        primary = p.blue, onPrimary = p.onBlue, primaryContainer = p.blueBg, onPrimaryContainer = if (p.dark) p.blueHover else p.blueHover,
        secondary = p.dim, onSecondary = p.surface, secondaryContainer = p.hover, onSecondaryContainer = p.text,
        tertiary = p.amber, onTertiary = p.surface, tertiaryContainer = p.amberBg, onTertiaryContainer = p.amber,
        error = p.red, onError = p.surface, errorContainer = p.redBg, onErrorContainer = p.red,
        background = p.canvas, onBackground = p.text,
        surface = p.canvas, onSurface = p.text, surfaceVariant = p.sub, onSurfaceVariant = p.muted,
        surfaceContainerLowest = p.surface, surfaceContainerLow = p.surface, surfaceContainer = p.surface,
        surfaceContainerHigh = p.surface, surfaceContainerHighest = p.sub, surfaceBright = p.surface, surfaceDim = p.sub,
        inverseSurface = if (p.dark) Color(0xFFE8E8EB) else Color(0xFF2A2A2E), inverseOnSurface = if (p.dark) Color(0xFF1A1A1C) else Color(0xFFF2F2F4),
        inversePrimary = if (p.dark) Color(0xFF245BCE) else Color(0xFFA4C2F4),
        outline = p.line, outlineVariant = p.line, scrim = Color.Black,
    )
}

/** System font throughout; sizes follow the host page (body 15, small 13, titles 17–22, semibold not bold). */
object PfType {
    private val f = FontFamily.Default
    val typography = Typography(
        headlineSmall = TextStyle(fontFamily = f, fontWeight = FontWeight.SemiBold, fontSize = 22.sp, lineHeight = 30.sp),
        titleLarge = TextStyle(fontFamily = f, fontWeight = FontWeight.SemiBold, fontSize = 20.sp, lineHeight = 28.sp),
        titleMedium = TextStyle(fontFamily = f, fontWeight = FontWeight.SemiBold, fontSize = 16.sp, lineHeight = 24.sp),
        titleSmall = TextStyle(fontFamily = f, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, lineHeight = 20.sp),
        bodyLarge = TextStyle(fontFamily = f, fontSize = 15.sp, lineHeight = 23.sp),
        bodyMedium = TextStyle(fontFamily = f, fontSize = 14.sp, lineHeight = 21.sp),
        bodySmall = TextStyle(fontFamily = f, fontSize = 13.sp, lineHeight = 19.sp),
        labelLarge = TextStyle(fontFamily = f, fontWeight = FontWeight.Medium, fontSize = 15.sp, lineHeight = 20.sp),
        labelMedium = TextStyle(fontFamily = f, fontWeight = FontWeight.Medium, fontSize = 13.sp, lineHeight = 18.sp),
        labelSmall = TextStyle(fontFamily = f, fontWeight = FontWeight.Medium, fontSize = 12.sp, lineHeight = 16.sp),
    )
    val mono = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 19.sp)
}

object PfShapes {
    val card = RoundedCornerShape(8.dp)
    val control = RoundedCornerShape(8.dp)
    val badge = RoundedCornerShape(4.dp)
    val shapes = Shapes(extraSmall = RoundedCornerShape(4.dp), small = RoundedCornerShape(6.dp), medium = card,
        large = RoundedCornerShape(12.dp), extraLarge = RoundedCornerShape(14.dp))
}

@Composable
fun PfTheme(dark: Boolean, content: @Composable () -> Unit) {
    val p = if (dark) DarkPalette else LightPalette
    CompositionLocalProvider(LocalPf provides p) {
        MaterialTheme(colorScheme = scheme(p), typography = PfType.typography, shapes = PfShapes.shapes, content = content)
    }
}
