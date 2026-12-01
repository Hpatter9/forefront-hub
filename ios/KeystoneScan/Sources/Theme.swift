import SwiftUI
import UIKit

/// Keystone's look, the same as the web screens (phone/assets/index.html): deep navy, panels with a thin blue
/// line, light blue for the main action, big type and big tap targets.
enum K {
  static func rgb(_ h: UInt32) -> Color { Color(uiColor: ui(h)) }
  static func ui(_ h: UInt32, _ a: CGFloat = 1) -> UIColor {
    UIColor(red: CGFloat((h >> 16) & 0xff) / 255, green: CGFloat((h >> 8) & 0xff) / 255, blue: CGFloat(h & 0xff) / 255, alpha: a)
  }
  static let bg = rgb(0x0a1c36)
  static let panel = rgb(0x0f2748)
  static let deep = rgb(0x071428)
  static let line = rgb(0x1d3a66)
  static let ink = rgb(0xeaf3ff)
  static let muted = rgb(0xa9c3e6)
  static let accent = rgb(0x7fd0ff)
  static let on = rgb(0x06203c)
  static let warn = rgb(0xffb38a)
  static let ok = rgb(0x9be0b4)
}

/// A screen: navy background, a top bar (round button, title, optional trailing control) and scrolling content.
struct KScreen<Trailing: View, Content: View>: View {
  let title: String
  var subtitle: String? = nil
  var leadingIcon = "chevron.left"
  let leading: () -> Void
  @ViewBuilder var trailing: () -> Trailing
  @ViewBuilder var content: () -> Content

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 12) {
        KRound(icon: leadingIcon, action: leading)
        VStack(alignment: .leading, spacing: 1) {
          Text(title).font(.system(size: 24, weight: .semibold)).foregroundStyle(K.ink).lineLimit(1).minimumScaleFactor(0.7)
          if let subtitle, !subtitle.isEmpty { Text(subtitle).font(.system(size: 15)).foregroundStyle(K.muted).lineLimit(1) }
        }
        Spacer(minLength: 0)
        trailing()
      }
      .padding(.horizontal, 18).padding(.top, 10).padding(.bottom, 8)
      ScrollView {
        VStack(alignment: .leading, spacing: 14) { content() }
          .padding(.horizontal, 18).padding(.bottom, 30).padding(.top, 6)
      }
      .scrollDismissesKeyboard(.interactively)
    }
    .background(K.bg.ignoresSafeArea())
    .foregroundStyle(K.ink)
    .tint(K.accent)
    .toolbar(.hidden, for: .navigationBar)
    .preferredColorScheme(.dark)
  }
}

extension KScreen where Trailing == EmptyView {
  init(title: String, subtitle: String? = nil, leadingIcon: String = "chevron.left", leading: @escaping () -> Void, @ViewBuilder content: @escaping () -> Content) {
    self.init(title: title, subtitle: subtitle, leadingIcon: leadingIcon, leading: leading, trailing: { EmptyView() }, content: content)
  }
}

/// The round 48pt button (back, close, more).
struct KRound: View {
  let icon: String
  var action: () -> Void = {}
  var body: some View {
    Button(action: action) { KRoundLabel(icon: icon) }.buttonStyle(.plain)
  }
}
struct KRoundLabel: View {
  let icon: String
  var body: some View {
    Image(systemName: icon).font(.system(size: 19, weight: .semibold)).foregroundStyle(K.ink)
      .frame(width: 48, height: 48)
      .overlay(Circle().stroke(K.line, lineWidth: 1))
      .contentShape(Circle())
  }
}

/// A panel with the thin blue line round it.
struct KCard<Content: View>: View {
  var padding: CGFloat = 16
  @ViewBuilder var content: () -> Content
  var body: some View {
    VStack(alignment: .leading, spacing: 10) { content() }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(padding)
      .background(K.panel, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(K.line, lineWidth: 1))
  }
}

/// "ROOMS", "WHOLE JOB": the small caption above a group.
struct KCap: View {
  let text: String
  init(_ text: String) { self.text = text }
  var body: some View {
    Text(text.uppercased()).font(.system(size: 15)).kerning(0.9).foregroundStyle(K.muted).padding(.top, 4)
  }
}

enum KButtonKind { case primary, line, plain, danger }

/// The app's buttons: light blue filled (the main thing to do), outlined in blue, or quiet.
struct KButton: View {
  let title: String
  var icon: String? = nil
  var kind = KButtonKind.line
  var busy = false
  let action: () -> Void
  @Environment(\.isEnabled) private var enabled

  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        if busy { ProgressView().tint(kind == .primary ? K.on : K.accent) } else if let icon { Image(systemName: icon).font(.system(size: 20, weight: .semibold)) }
        Text(title).font(.system(size: 19, weight: kind == .primary ? .semibold : .medium)).lineLimit(1).minimumScaleFactor(0.75)
      }
      .frame(maxWidth: .infinity, minHeight: 56)
      .padding(.horizontal, 14)
      .foregroundStyle(fg)
      .background(kind == .primary ? K.accent : Color.clear, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(border, lineWidth: kind == .plain ? 0 : 1))
      .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
      .opacity(enabled ? 1 : 0.45)
    }
    .buttonStyle(.plain)
  }
  private var fg: Color {
    switch kind {
    case .primary: return K.on
    case .line: return K.accent
    case .plain: return K.ink
    case .danger: return K.warn
    }
  }
  private var border: Color {
    switch kind {
    case .primary, .line: return K.accent
    case .plain: return .clear
    case .danger: return K.warn.opacity(0.6)
    }
  }
}

/// One line of figures: the label on the left, the value on the right.
struct KStat: View {
  let label: String, value: String
  init(_ label: String, _ value: String) { self.label = label; self.value = value }
  var body: some View {
    HStack(alignment: .firstTextBaseline) {
      Text(label).font(.system(size: 17)).foregroundStyle(K.muted)
      Spacer(minLength: 12)
      Text(value).font(.system(size: 17, weight: .medium)).monospacedDigit().foregroundStyle(K.ink).multilineTextAlignment(.trailing)
    }
  }
}

/// A big tappable row like the web app's lists: a title, a line under it, and a chevron.
struct KRow: View {
  let title: String
  let sub: String
  var badge: String? = nil
  var body: some View {
    HStack(spacing: 14) {
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 8) {
          Text(title).font(.system(size: 20, weight: .medium)).foregroundStyle(K.ink).lineLimit(1)
          if let badge { Image(systemName: badge).font(.system(size: 14)).foregroundStyle(K.muted) }
        }
        Text(sub).font(.system(size: 16)).foregroundStyle(K.muted).lineLimit(2)
      }
      Spacer(minLength: 0)
      Image(systemName: "chevron.right").font(.system(size: 16, weight: .semibold)).foregroundStyle(K.muted)
    }
    .frame(maxWidth: .infinity, minHeight: 78, alignment: .leading)
    .padding(.horizontal, 16).padding(.vertical, 8)
    .background(K.panel, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(K.line, lineWidth: 1))
    .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
  }
}

/// A text box in the app's style.
struct KField: View {
  let label: String
  let placeholder: String
  @Binding var text: String
  var multiline = false
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if !label.isEmpty { Text(label).font(.system(size: 15)).foregroundStyle(K.muted) }
      Group {
        if multiline { TextField(placeholder, text: $text, axis: .vertical).lineLimit(3...10) } else { TextField(placeholder, text: $text) }
      }
      .font(.system(size: 19))
      .foregroundStyle(K.ink)
      .padding(.horizontal, 14).padding(.vertical, 14)
      .background(K.deep, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(K.line, lineWidth: 1))
    }
  }
}
