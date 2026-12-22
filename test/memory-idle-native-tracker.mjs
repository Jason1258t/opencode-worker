// Модель не получает разрешения вызывать трекер, даже локальный.
console.error('Native acceptance: tracker CLI writes are forbidden');
process.exitCode = 77;
