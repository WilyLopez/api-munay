import { describe, expect, it, vi } from 'vitest';
import type { ServicioPrisma } from '../prisma/prisma.service.js';
import { VisitasService, VIGENCIA_MS } from './visitas.service.js';

const destino = { id: 'destino-id', nombre: 'Túcume', slug: 'tucume' };
const encargado = { id: 'encargado-id', rol: 'ADMIN_DESTINO' } as const;

function prepararServicio() {
  const creadoEn = new Date('2026-11-15T15:00:00Z');
  const venceEn = new Date('2026-11-15T15:01:00Z');
  const vigente = { id: 'qr-vigente', creadoEn, venceEn };
  const nuevo = { id: 'qr-nuevo', creadoEn, venceEn };
  const codigos = {
    findFirst: vi.fn().mockResolvedValue(vigente),
    update: vi.fn().mockResolvedValue(vigente),
    create: vi.fn().mockResolvedValue(nuevo),
  };
  const cliente = {
    destino: {
      findFirst: vi.fn().mockResolvedValue(destino),
      count: vi.fn().mockResolvedValue(1),
    },
    visitaVerificada: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    $transaction: <T>(accion: (tx: unknown) => Promise<T>) =>
      accion({ $queryRaw: vi.fn(), codigoVisita: codigos }),
  };
  const servicio = new VisitasService({ cliente } as unknown as ServicioPrisma);
  return { servicio, cliente, codigos, vigente, nuevo };
}

describe('Renovación del QR del destino', () => {
  it('invalida el QR que se muestra y emite otro', async () => {
    const { servicio, codigos, vigente, nuevo } = prepararServicio();
    const resultado = await servicio.sincronizar(
      encargado,
      destino.slug,
      true,
      vigente.id,
    );
    expect(codigos.update).toHaveBeenCalledWith({
      where: { id: vigente.id },
      data: { anuladoEn: expect.any(Date) },
    });
    expect(resultado.codigo.id).toBe(nuevo.id);
  });

  it('genera el nuevo QR con vigencia de respaldo de seguridad', async () => {
    const { servicio, codigos } = prepararServicio();
    codigos.findFirst.mockResolvedValue(null);
    await servicio.sincronizar(encargado, destino.slug, false);
    const { creadoEn, venceEn } = codigos.create.mock.calls[0][0].data;
    expect(venceEn.getTime() - creadoEn.getTime()).toBe(VIGENCIA_MS);
  });

  it('respeta duracionQrSegundos configurada en el destino y renueva códigos sin escanear al cambiarla', async () => {
    const codigos = {
      findFirst: vi.fn().mockResolvedValue(null),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      create: vi.fn().mockImplementation(({ data }: { data: { creadoEn: Date; venceEn: Date } }) => ({
        id: 'qr-custom-duracion',
        ...data,
      })),
    };
    const cliente = {
      destino: {
        findFirst: vi.fn().mockResolvedValue({
          ...destino,
          informacion: { duracionQrSegundos: 45 },
        }),
        findUnique: vi.fn().mockResolvedValue({
          informacion: { duracionQrSegundos: 900 },
        }),
        update: vi.fn().mockResolvedValue({}),
        count: vi.fn().mockResolvedValue(1),
      },
      codigoVisita: codigos,
      visitaVerificada: {
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      $transaction: <T>(accion: (tx: unknown) => Promise<T>) =>
        accion({ $queryRaw: vi.fn(), codigoVisita: codigos }),
    };
    const servicio = new VisitasService({ cliente } as unknown as ServicioPrisma);
    await servicio.sincronizar(encargado, destino.slug, false);
    const creado = codigos.create.mock.calls[0][0].data;
    expect(creado.venceEn.getTime() - creado.creadoEn.getTime()).toBe(45_000);

    await servicio.guardarConfig3d(encargado, destino.slug, {
      duracionQrSegundos: 60,
    });
    expect(cliente.destino.update).toHaveBeenCalledWith({
      where: { id: destino.id },
      data: {
        informacion: expect.objectContaining({ duracionQrSegundos: 60 }),
      },
    });
    expect(codigos.updateMany).toHaveBeenCalledWith({
      where: { destinoId: destino.id, usadoEn: null, anuladoEn: null },
      data: { anuladoEn: expect.any(Date) },
    });
  });

  it('conserva el QR vigente cuando otra pantalla ya hizo la renovación', async () => {
    const { servicio, codigos, vigente } = prepararServicio();
    const resultado = await servicio.sincronizar(
      encargado,
      destino.slug,
      true,
      'qr-anterior',
    );
    expect(resultado.codigo.id).toBe(vigente.id);
    expect(codigos.update).not.toHaveBeenCalled();
    expect(codigos.create).not.toHaveBeenCalled();
  });
});

describe('Período de las estadísticas del atractivo', () => {
  it('agrupa tres meses de Lima y aplica el mismo intervalo a las reseñas', async () => {
    vi.useFakeTimers();
    try {
      const ahora = new Date('2026-11-01T04:50:00Z');
      vi.setSystemTime(ahora);
      const desde = new Date('2026-08-01T05:00:00Z');
      const filtro = {
        destinoId: destino.id,
        retiradaEn: null,
        creadaEn: { gte: desde, lte: ahora },
      };
      const cliente = {
        destino: { findFirst: vi.fn().mockResolvedValue(destino) },
        visitaVerificada: { count: vi.fn().mockResolvedValue(1) },
        $queryRaw: vi.fn().mockResolvedValue([{ mes: '2026-10', total: 3 }]),
        resena: {
          aggregate: vi.fn().mockResolvedValue({
            _avg: { calificacion: 4.5 },
            _count: { _all: 2 },
          }),
          findMany: vi.fn().mockResolvedValue([]),
        },
      };
      const servicio = new VisitasService({
        cliente,
      } as unknown as ServicioPrisma);
      const resultado = await servicio.estadisticas(encargado, destino.slug, 3);
      expect(cliente.destino.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            slug: destino.slug,
            administradores: { some: { usuarioId: encargado.id } },
          },
        }),
      );
      expect(cliente.$queryRaw.mock.calls[0].slice(1)).toEqual([
        destino.id,
        desde,
        ahora,
      ]);
      expect(cliente.resena.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({ where: filtro }),
      );
      expect(cliente.resena.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: filtro }),
      );
      expect(resultado).toMatchObject({
        tendencia: [
          { mes: '2026-08', total: 0 },
          { mes: '2026-09', total: 0 },
          { mes: '2026-10', total: 3 },
        ],
        totalVisitas: 3,
        totalResenas: 2,
        promedio: 4.5,
        visitasConResena: 1,
      });
      expect(cliente.visitaVerificada.count).toHaveBeenCalledWith({
        where: {
          destinoId: destino.id,
          verificadaEn: { gte: desde, lte: ahora },
          resena: { is: { retiradaEn: null, creadaEn: { lte: ahora } } },
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Permisos individuales de visita', () => {
  it('admite dos turistas con el mismo QR y protege el plazo, la ubicación y los reintentos', async () => {
    vi.useFakeTimers();
    try {
      const inicio = new Date('2026-11-17T15:00:00Z');
      vi.setSystemTime(inicio);
      const id = '11111111-1111-4111-8111-111111111111';
      const texto = `munay:visita:${id}`;
      const lugar = { ...destino, latitud: -6.7, longitud: -79.8 };
      const ubicacion = { latitud: -6.7, longitud: -79.8, precision: 10 };
      const codigo = {
        id,
        destino: lugar,
        usadoEn: null,
        anuladoEn: null,
        venceEn: new Date(inicio.getTime() + 60_000),
      };
      const turista = (id: string) => ({ id, rol: 'TURISTA' as const });
      const primero = turista('primero');
      const segundo = turista('segundo');
      const tercero = turista('tercero');
      const foraneo = turista('foraneo');
      const permisos = new Map<string, { venceEn: Date }>();
      const visitas = new Map<string, { id: string; verificadaEn: Date }>();
      const id2 = 'b2345678-1234-1234-1234-1234567890ab';
      const texto2 = `munay:visita:${id2}`;
      const codigo2 = {
        id: id2,
        destino: lugar,
        usadoEn: null,
        anuladoEn: null,
        venceEn: new Date(inicio.getTime() + 60_000),
      };
      const idExpirado = 'c2345678-1234-1234-1234-1234567890ab';
      const expirado = {
        id: idExpirado,
        destino: lugar,
        usadoEn: null,
        anuladoEn: null,
        venceEn: new Date(inicio.getTime() + 50_000),
      };
      const codigos = {
        findUnique: vi.fn().mockImplementation(({ where }: { where: { id: string } }) => {
          if (where.id === id) return Promise.resolve(codigo);
          if (where.id === id2) return Promise.resolve(codigo2);
          if (where.id === idExpirado) return Promise.resolve(expirado);
          return Promise.resolve(null);
        }),
        update: vi.fn().mockImplementation(({ where, data }: { where: { id: string }; data: { usadoEn: Date } }) => {
          if (where.id === id) Object.assign(codigo, data);
          if (where.id === id2) Object.assign(codigo2, data);
        }),
      };
      const crearVisita = vi.fn(
        ({ data }: { data: { usuarioId: string; verificadaEn: Date } }) => {
          const visita = {
            id: data.usuarioId,
            verificadaEn: data.verificadaEn,
          };
          visitas.set(data.usuarioId, visita);
          return visita;
        },
      );
      const tx = {
        $queryRaw: vi.fn(),
        codigoVisita: codigos,
        permisoVisita: {
          findUnique: ({
            where,
          }: {
            where: { codigoId_usuarioId: { usuarioId: string } };
          }) => permisos.get(where.codigoId_usuarioId.usuarioId),
          deleteMany: vi.fn(),
          create: ({ data }: { data: { usuarioId: string; venceEn: Date } }) =>
            permisos.set(data.usuarioId, data),
          delete: ({
            where,
          }: {
            where: { codigoId_usuarioId: { usuarioId: string } };
          }) => permisos.delete(where.codigoId_usuarioId.usuarioId),
        },
        visitaVerificada: {
          findUnique: ({
            where,
          }: {
            where: { usuarioId_destinoId: { usuarioId: string } };
          }) => visitas.get(where.usuarioId_destinoId.usuarioId),
          create: crearVisita,
        },
      };
      const cliente = {
        ...tx,
        $transaction: <T>(accion: (tx: unknown) => Promise<T>) => accion(tx),
      };
      const servicio = new VisitasService({
        cliente,
      } as unknown as ServicioPrisma);

      // El primer visitante prepara y consume el QR descartable
      await expect(
        servicio.prepararVerificacion(primero, texto),
      ).resolves.toMatchObject({
        estado: 'ubicacion',
      });
      expect(codigo.usadoEn).toEqual(inicio);

      // Si otro turista intenta usar el mismo QR, es rechazado
      await expect(
        servicio.prepararVerificacion(segundo, texto),
      ).rejects.toThrow('Este QR ya fue usado');

      await expect(
        servicio.verificar(primero, texto, lugar.slug, ubicacion),
      ).resolves.toMatchObject({
        yaVerificada: false,
      });

      // El segundo visitante usa el nuevo QR generado automáticamente
      await expect(
        servicio.prepararVerificacion(segundo, texto2),
      ).resolves.toMatchObject({
        estado: 'ubicacion',
      });
      expect(permisos.get(segundo.id)?.venceEn).toEqual(
        new Date(inicio.getTime() + 300_000),
      );

      vi.setSystemTime(new Date(inicio.getTime() + 75_000));
      // Un foráneo intenta usar un QR viejo expirado
      await expect(
        servicio.prepararVerificacion(foraneo, `munay:visita:${expirado.id}`),
      ).rejects.toThrow('El QR expiró');

      await expect(
        servicio.verificar(foraneo, `munay:visita:${expirado.id}`, lugar.slug, ubicacion),
      ).rejects.toThrow('El permiso');

      await expect(
        servicio.verificar(segundo, texto2, lugar.slug, {
          ...ubicacion,
          latitud: -6.8,
        }),
      ).rejects.toThrow('Acércate');
      await expect(
        servicio.verificar(segundo, texto2, lugar.slug, ubicacion),
      ).resolves.toMatchObject({
        yaVerificada: false,
      });
      expect(permisos.has(segundo.id)).toBe(false);

      vi.setSystemTime(new Date(inicio.getTime() + 300_000));
      await expect(
        servicio.verificar(tercero, texto, lugar.slug, ubicacion),
      ).rejects.toThrow('El permiso');
      await expect(
        servicio.verificar(segundo, texto2, lugar.slug, ubicacion),
      ).resolves.toMatchObject({
        yaVerificada: true,
      });
      expect(crearVisita).toHaveBeenCalledTimes(2);
      expect(crearVisita).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          data: expect.objectContaining({
            codigoId: id2,
            usuarioId: segundo.id,
          }),
        }),
      );
      expect(codigos.update).toHaveBeenCalledWith({
        where: { id },
        data: { usadoEn: expect.any(Date) },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Pantalla pública del QR', () => {
  it('comparte el QR vigente sin exponer el historial de visitas', async () => {
    const { servicio, cliente, codigos, vigente } = prepararServicio();
    const resultado = await servicio.consultarPantallaPublica(destino.slug);
    expect(cliente.destino.findFirst).toHaveBeenCalledWith({
      where: { slug: destino.slug, estadoEditorial: 'publicada' },
      select: {
        id: true,
        nombre: true,
        slug: true,
        imagenUrl: true,
        informacion: true,
      },
    });
    expect(resultado.codigo.id).toBe(vigente.id);
    expect(resultado).not.toHaveProperty('recientes');
    expect(resultado).not.toHaveProperty('totalHoy');
    expect(codigos.update).not.toHaveBeenCalled();
    expect(cliente.visitaVerificada.findMany).not.toHaveBeenCalled();
  });

  it('rechaza atractivos que no están publicados', async () => {
    const { servicio, cliente, codigos } = prepararServicio();
    cliente.destino.findFirst.mockResolvedValueOnce(null);
    await expect(
      servicio.consultarPantallaPublica(destino.slug),
    ).rejects.toThrow('El atractivo no está disponible.');
    expect(codigos.create).not.toHaveBeenCalled();
  });
});
