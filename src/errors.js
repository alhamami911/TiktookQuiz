/** An expected failure whose Arabic message is safe to show to the host. */
export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export const badRequest = (message) => new AppError(400, message);
export const notFound = () => new AppError(404, 'غير موجود');
export const conflict = (message) => new AppError(409, message);
