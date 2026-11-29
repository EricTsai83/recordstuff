// A window the live test records and drives (plan 103): coloured stripes, its CGWindowID printed, then commands read
// from the FIFO named by its argument, one per line: minimize, restore, resize W H, close (the window, then the app),
// quit.
import AppKit

final class Stripes: NSView {
    override func draw(_ dirty: NSRect) {
        let colors: [NSColor] = [.systemRed, .systemOrange, .systemYellow, .systemBlue]
        let width = bounds.width / 4
        for (index, color) in colors.enumerated() {
            color.setFill()
            NSRect(x: CGFloat(index) * width, y: 0, width: width, height: bounds.height).fill()
        }
    }
}

final class Target: NSObject, NSApplicationDelegate {
    var window: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let window = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 640, height: 400),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        self.window = window
        window.title = "RecordStuff live window"
        window.isReleasedWhenClosed = false
        let stripes = Stripes(frame: window.contentView!.bounds)
        stripes.autoresizingMask = [.width, .height]
        window.contentView = stripes
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        print("WINDOW \(window.windowNumber) PID \(getpid())")
        fflush(stdout)
        let path = CommandLine.arguments[1]
        Thread.detachNewThread {
            while let file = fopen(path, "r") {
                var line: UnsafeMutablePointer<CChar>? = nil
                var capacity = 0
                while getline(&line, &capacity, file) > 0 {
                    let command = String(cString: line!).trimmingCharacters(in: .whitespacesAndNewlines)
                    DispatchQueue.main.async { self.run(command) }
                }
                fclose(file)
            }
        }
    }

    func run(_ command: String) {
        let parts = command.split(separator: " ").map(String.init)
        switch parts.first {
        case "minimize": window?.miniaturize(nil)
        case "restore": window?.deminiaturize(nil)
        case "resize": window?.setContentSize(NSSize(width: Double(parts[1]) ?? 640, height: Double(parts[2]) ?? 400))
        // Closed and let go, so the window server destroys it, as most apps' closed windows are.
        // Closed with its app: the window server drops the window at once. An AppKit window closed in place can linger
        // while AppKit still holds it (2026-11-30), which the window server then still lists.
        case "close": window?.close(); exit(0)
        case "quit": NSApp.terminate(nil)
        default: break
        }
        print("DID \(command)")
        fflush(stdout)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let target = Target()
app.delegate = target
app.run()
