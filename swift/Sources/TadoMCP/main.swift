import Foundation
import TadoMCPServer

exit(await runServer(environment: ProcessInfo.processInfo.environment))
