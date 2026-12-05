// MAC-ONLY: SwiftUI, AVFoundation, VisionKit, Vision, PhotosUI (iOS SDK). Not compiled on Linux.
//
// Adding a host (plan-ios §2.5, §3; Android AND2 parity): scan (VisionKit DataScanner, AVFoundation fallback, 「从图片识别」),
// the 「这是主机网址…」 hint for the host page's address QR (QRLABEL), the confirm page with the cleartext warning, and
// 「手动填写」 (address + host key; the key is used once and dropped).
import AVFoundation
import PhotosUI
import PolyforgeCore
import SwiftUI
import Vision
import VisionKit

struct ScanView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var camera = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var photo: PhotosPickerItem?

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                Color.black
                switch camera {
                case .authorized:
                    QRScanner { text in model.scanned(text) }
                case .notDetermined:
                    Button("允许使用相机") {
                        AVCaptureDevice.requestAccess(for: .video) { _ in
                            DispatchQueue.main.async { camera = AVCaptureDevice.authorizationStatus(for: .video) }
                        }
                    }.buttonStyle(.borderedProminent)
                default:
                    VStack(spacing: 12) {
                        Text("没有相机权限").foregroundStyle(.white)
                        Button("去系统设置开启相机权限") {
                            if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) }
                        }.buttonStyle(.borderedProminent)
                    }
                }
            }
            .frame(maxHeight: .infinity)
            VStack(alignment: .leading, spacing: 10) {
                if let hint = model.scanHint {
                    Text(hint.text).font(.subheadline).foregroundStyle(Theme.amber)
                        .padding(10).background(Theme.amberBg, in: RoundedRectangle(cornerRadius: 8))
                    if let o = hint.prefill {
                        Button("用「手动填写」添加 \(Origins.displayName(o))") { model.scanHint = nil; model.sheet = .manual(prefill: o) }
                    }
                } else {
                    Text("扫描电脑上主机页面「设置 → 对外访问 → 手机 → 添加手机」显示的二维码。只扫你自己主机设置页里的码。")
                        .font(.subheadline).foregroundStyle(Theme.muted)
                }
                HStack {
                    PhotosPicker(selection: $photo, matching: .images) { Label("从图片识别", systemImage: "photo") }
                    Spacer()
                    Button("手动填写") { model.scanHint = nil; model.sheet = .manual(prefill: "") }
                }
            }
            .padding(16)
            .background(Theme.canvas)
        }
        .navigationTitle("扫码添加")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { model.scanHint = nil; dismiss() } } }
        .onChange(of: photo) { _, item in
            guard let item else { return }
            Task {
                let data = try? await item.loadTransferable(type: Data.self)
                photo = nil
                if let data, let text = QRImage.decode(data) { model.scanned(text) } else { model.scanHint = ("这张图片里没有找到二维码。", nil) }
            }
        }
    }
}

/// QR codes in a still image (「从图片识别」): Vision's barcode detector.
enum QRImage {
    static func decode(_ data: Data) -> String? {
        guard let img = UIImage(data: data)?.cgImage else { return nil }
        let req = VNDetectBarcodesRequest()
        req.symbologies = [.qr]
        try? VNImageRequestHandler(cgImage: img).perform([req])
        return req.results?.compactMap(\.payloadStringValue).first
    }
}

/// VisionKit's DataScanner where supported (A12+, plan-ios I12), else an AVFoundation QR reader.
struct QRScanner: View {
    let onCode: (String) -> Void
    var body: some View {
        if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
            DataScannerView(onCode: onCode)
        } else {
            AVScannerView(onCode: onCode)
        }
    }
}

struct DataScannerView: UIViewControllerRepresentable {
    let onCode: (String) -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let vc = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced,
                                           recognizesMultipleItems: false, isHighFrameRateTrackingEnabled: false,
                                           isPinchToZoomEnabled: true, isGuidanceEnabled: true, isHighlightingEnabled: true)
        vc.delegate = context.coordinator
        try? vc.startScanning()
        return vc
    }

    func updateUIViewController(_ vc: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ vc: DataScannerViewController, coordinator: Coordinator) { vc.stopScanning() }

    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onCode: (String) -> Void
        var last: String?
        init(onCode: @escaping (String) -> Void) { self.onCode = onCode }

        func dataScanner(_ s: DataScannerViewController, didAdd added: [RecognizedItem], allItems: [RecognizedItem]) {
            for item in added {
                if case .barcode(let b) = item, let text = b.payloadStringValue, text != last {
                    last = text
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onCode(text)
                }
            }
        }
    }
}

struct AVScannerView: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    func makeUIViewController(context: Context) -> AVScannerController { AVScannerController(onCode: onCode) }
    func updateUIViewController(_ vc: AVScannerController, context: Context) {}
}

final class AVScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    let onCode: (String) -> Void
    private let session = AVCaptureSession()
    private var preview: AVCaptureVideoPreviewLayer?
    private var last: String?

    init(onCode: @escaping (String) -> Void) { self.onCode = onCode; super.init(nibName: nil, bundle: nil) }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let dev = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: dev), session.canAddInput(input) else {
            let l = UILabel(); l.text = "相机无法打开。可以用「从图片识别」或「手动填写」。"; l.textColor = .white; l.numberOfLines = 0
            l.frame = view.bounds.insetBy(dx: 20, dy: 20); l.autoresizingMask = [.flexibleWidth, .flexibleHeight]; view.addSubview(l)
            return
        }
        session.addInput(input)
        let out = AVCaptureMetadataOutput()
        if session.canAddOutput(out) {
            session.addOutput(out)
            out.setMetadataObjectsDelegate(self, queue: .main)
            out.metadataObjectTypes = [.qr]
        }
        let p = AVCaptureVideoPreviewLayer(session: session)
        p.videoGravity = .resizeAspectFill
        view.layer.addSublayer(p)
        preview = p
        DispatchQueue.global(qos: .userInitiated).async { [session] in session.startRunning() }
    }

    override func viewDidLayoutSubviews() { super.viewDidLayoutSubviews(); preview?.frame = view.bounds }
    override func viewWillDisappear(_ animated: Bool) { super.viewWillDisappear(animated); session.stopRunning() }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard let text = (objects.first as? AVMetadataMachineReadableCodeObject)?.stringValue, text != last else { return }
        last = text
        onCode(text)
    }
}

/// The confirm page (Android AND2 parity): the full origin, 「只扫你自己主机设置页里的码」, the cleartext warning.
struct ConfirmPairView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let link: Origins.PairingLink
    @State private var deviceName = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Card {
                    Text("添加这台主机？").font(.headline).foregroundStyle(Theme.text)
                    Text(link.origin).font(.body.monospaced()).foregroundStyle(Theme.text).textSelection(.enabled)
                    Text("只扫你自己主机设置页里的码。添加后，这台 iPhone 会出现在主机「设置 → 对外访问 → 手机」的设备列表里，可随时在那里移除。")
                        .font(.footnote).foregroundStyle(Theme.muted)
                }
                if model.cleartext(link.origin) {
                    Card {
                        Badge(text: "明文", fg: Theme.amber, bg: Theme.amberBg)
                        Text("这个地址使用 http：设备凭据和页面内容在网络上不加密，同一网络中的人可能看到。只在你信任的网络里使用；更安全的做法是开启主机的「对外访问」并通过 Tailscale 连接。")
                            .font(.footnote).foregroundStyle(Theme.amber)
                    }
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("这台 iPhone 在主机上的名字").font(.caption).foregroundStyle(Theme.muted)
                    TextField(AppInfo.model, text: $deviceName).textFieldStyle(.roundedBorder)
                }
                if let g = model.pairGate { TailscaleCard(gate: g) }
                if let e = model.pairError {
                    Text(e).font(.subheadline).foregroundStyle(Theme.red)
                }
                Button {
                    model.settings.deviceName = deviceName
                    model.confirmPair(link)
                } label: {
                    Text(model.cleartext(link.origin) ? "仍然添加（明文）" : "添加").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent).controlSize(.large).disabled(model.pairBusy)
                if model.pairBusy { ProgressView("正在添加…") }
            }
            .padding(16)
        }
        .background(Theme.canvas)
        .navigationTitle("确认主机")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { deviceName = model.settings.deviceName }
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { model.pairGate = nil; dismiss() } } }
    }
}

/// 「手动填写」: address (no scheme = http) and host key; device name editable before the first claim (I15).
struct ManualEntryView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let prefill: String
    @State private var address = ""
    @State private var key = ""
    @State private var deviceName = ""

    var body: some View {
        Form {
            Section {
                TextField("主机地址，例如 192.168.1.5:30080", text: $address)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                SecureField("主机密钥", text: $key)
            } footer: {
                Text("主机密钥只用于这一次添加，不会保存在 iPhone 上。没有写 http/https 时按 http 处理。")
            }
            Section("这台 iPhone 在主机上的名字") {
                TextField(AppInfo.model, text: $deviceName)
            }
            if let g = model.pairGate { Section { TailscaleCard(gate: g) } }
            if let e = model.pairError { Section { Text(e).foregroundStyle(Theme.red) } }
            Section {
                Button {
                    model.settings.deviceName = deviceName
                    model.submitManual(address: address, key: key)
                } label: { Text("添加").frame(maxWidth: .infinity) }
                .disabled(model.pairBusy || address.isEmpty || key.isEmpty)
                if model.pairBusy { ProgressView("正在添加…") }
            }
        }
        .navigationTitle("手动填写")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { model.pairGate = nil; dismiss() } } }
        .onAppear {
            if address.isEmpty { address = prefill }
            deviceName = model.settings.deviceName
        }
    }
}
