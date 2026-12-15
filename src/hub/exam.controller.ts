import { Controller, Get, NotFoundException, Param, Query, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Public } from './auth.js';
import { ExamService } from './exam.service.js';

// The exam's pages. No key: exam jobs fetch them like any other site, but only while their exam runs (an old token is a 404, so an old answer can't be replayed).
@ApiExcludeController()
@Controller('exam')
@Public()
export class ExamController {
  constructor(private readonly exam: ExamService) {}

  @Get(':token/:test')
  page(@Param('token') token: string, @Param('test') test: string, @Query('hop') hop: string | undefined, @Req() req: Request, @Res() res: Response) {
    const p = this.exam.page(token, test, hop, req.headers);
    if (!p) throw new NotFoundException();
    res.status(p.status).set('cache-control', 'no-store');
    if (p.location) return res.set('location', p.location).end();
    return res.type('html').send(p.body);
  }
}
