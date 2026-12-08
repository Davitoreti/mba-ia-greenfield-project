import { Module } from '@nestjs/common';
import { VideosModule } from './videos.module';
import { VideosController } from './videos.controller';

@Module({ imports: [VideosModule], controllers: [VideosController] })
export class VideosHttpModule {}
