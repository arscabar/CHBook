import { io } from "socket.io-client";

const socketUrl = import.meta.env.VITE_SOCKET_URL || undefined;

export const socket = io(socketUrl, {
  autoConnect: true,
  transports: ["websocket", "polling"]
});
