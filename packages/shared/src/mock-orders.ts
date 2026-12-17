import type { Order } from "./types";

/** TODO: Replace with Firestore query once Firebase is wired up */
export const MOCK_ORDERS: Order[] = [
  {
    id: "FE-1001",
    sessionId: "demo-session",
    customerId: "1155123456",
    customerName: "Demo Customer",
    items: [
      { itemId: "indomie-goreng", name: "Indomie Mi Goreng", price: 8, quantity: 2 },
      { itemId: "coke-can", name: "Coca-Cola Can", price: 6, quantity: 1 },
    ],
    status: "accepted",
    college: "Shaw College",
    hall: "Kuo Mou Hall",
    roomNumber: "301",
    lobbyPoint: "Kuo Mou Hall lobby",
    subtotal: 22,
    deliveryFee: 10,
    total: 32,
    paymentReceived: false,
    runnerId: "demo-runner",
    runnerName: "Alex",
    createdAt: new Date("2026-08-14T09:30:00"),
    updatedAt: new Date("2026-08-14T09:45:00"),
  },
  {
    id: "FE-1002",
    sessionId: "demo-session-2",
    customerId: "1155987654",
    customerName: "Jamie Lee",
    items: [
      { itemId: "nissin-cup-curry", name: "Nissin Cup Noodles Curry", price: 9, quantity: 3 },
      { itemId: "lays-classic", name: "Lays Classic Potato Chips", price: 12, quantity: 1 },
    ],
    status: "paid",
    college: "United College",
    hall: "Adam Schall",
    roomNumber: "205",
    lobbyPoint: "Adam Schall lobby",
    subtotal: 39,
    deliveryFee: 10,
    total: 49,
    paymentReceived: true,
    paymentProvider: "airwallex",
    createdAt: new Date("2026-08-14T10:15:00"),
    updatedAt: new Date("2026-08-14T10:15:00"),
  },
  {
    id: "FE-1003",
    sessionId: "demo-session-3",
    customerId: "1155111222",
    customerName: "Chris Wong",
    items: [
      { itemId: "pocari-sweat", name: "Pocari Sweat 500ml", price: 9, quantity: 2 },
      { itemId: "oreo-original", name: "Oreo Original", price: 14, quantity: 1 },
    ],
    status: "paid",
    college: "Chung Chi College",
    hall: "Ming Hua",
    roomNumber: "108",
    lobbyPoint: "Ming Hua lobby",
    subtotal: 32,
    deliveryFee: 10,
    total: 42,
    paymentReceived: true,
    paymentProvider: "airwallex",
    createdAt: new Date("2026-08-14T11:00:00"),
    updatedAt: new Date("2026-08-14T11:00:00"),
  },
  {
    id: "FE-1004",
    sessionId: "demo-session-4",
    customerId: "1155333444",
    customerName: "Sam Ng",
    items: [
      { itemId: "samyang-2x", name: "Samyang 2x Spicy Ramen", price: 15, quantity: 1 },
    ],
    status: "purchased",
    college: "New Asia College",
    hall: "Chih Hsing Hall",
    roomNumber: "401",
    lobbyPoint: "Chih Hsing Hall lobby",
    subtotal: 15,
    deliveryFee: 10,
    total: 25,
    paymentReceived: false,
    runnerId: "demo-runner",
    runnerName: "Jamie",
    createdAt: new Date("2026-08-14T08:00:00"),
    updatedAt: new Date("2026-08-14T08:40:00"),
    pickedUpAt: new Date("2026-08-14T08:40:00"),
  },
];

export function getMockOrderById(orderId: string): Order | undefined {
  return MOCK_ORDERS.find(
    (o) => o.id.toLowerCase() === orderId.trim().toLowerCase(),
  );
}

export function getMockPendingOrders(): Order[] {
  // Match live board: claimable paid + paymentReceived (not status alone).
  return MOCK_ORDERS.filter(
    (o) =>
      o.status === "paid" && o.paymentReceived === true && !o.runnerId,
  );
}

export function getMockRunnerOrders(
  runnerId: string,
  deliveredOnly = false,
): Order[] {
  return MOCK_ORDERS.filter((o) => {
    if (o.runnerId !== runnerId) return false;
    if (deliveredOnly) return o.status === "delivered";
    return o.status === "accepted" || o.status === "purchased";
  });
}

export function getMockActiveOrders(): Order[] {
  return MOCK_ORDERS.filter((o) =>
    ["accepted", "purchased"].includes(o.status),
  );
}

/** TODO: Replace with Firestore write */
export function addMockOrder(order: Order): void {
  MOCK_ORDERS.unshift(order);
}
